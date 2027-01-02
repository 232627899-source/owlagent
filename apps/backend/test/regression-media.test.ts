/**
 * 图像、视频、语音和媒体回归测试。跨域共用的测试工具见 test/regression-helpers.ts。
 * 运行：在 apps/backend 下 `npm test`（或 `npx tsx --test test/regression-media.test.ts`）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process'; // 依赖对账门禁跑 scripts 用（非 shell）
import { findClip, type Clip, type Material, type Project } from '../../frontend/src/utils/timeline.js';
import type { StudioEditorState } from '../../frontend/src/utils/studio-project-doc.js';

import { redact, initFileLog, closeFileLog, createLogger } from '../src/core/logger.js';
import { shouldProxy } from '../src/core/proxy.js';
import { cronMatches, fireKey, nextRun } from '../src/jobs/cron.js';
import { MediaStore, MIN_IMAGE_BYTES } from '../src/media/store.js';
import { createMediaGuard, mediaGoneFallback, MEDIA_SESSION_COOKIE } from '../src/media/guard.js';
import { producedFilesFromEvent, buildFilesNote, normalizeOpenAIContent, streamErrorChunkContent } from '../src/apiservice/routes.js';
import {
  resolveWorkspaceKey,
  defaultWorkspaceKey,
  newRoleWorkspaceKey,
  isDefaultWorkspace,
  ROLE_WS_PREFIX,
} from '../src/roles/workspace.js';
import { MaterialsTaskStore } from '../src/materials/store.js';
import { MaterialsTaskManager, catSummary, buildMaterialsDoneMessage } from '../src/materials/executor.js';
import { KbCompileTaskStore } from '../src/kbcompile/store.js';
import { KbCompileTaskManager, buildKbCompilePayload, buildKbCompileDoneMessage, chunkByLines, KB_MAX } from '../src/kbcompile/executor.js';
import { ModelStore, LOCAL_ROLE_PROVIDER } from '../src/models/store.js';
import { isAsrHallucination, cleanAsrText } from '../src/chat/asr-hallucination.js';
import { modelFitsRole, pickRoleModel, pickGenImageModel } from '../src/models/model-kinds.js';
import { RELAY_MEDIA_CAT, relayCat } from '../src/models/relay-catalog.js';
import { normalizeBaseURL } from '../src/models/routes.js';
import { codingProfile, isReasoningModel } from '../src/models/coding-profile.js';
import { KnowledgeStore, MAX_CONTENT, KNOWLEDGE_PKG_KIND, SHARED_KB_KEY } from '../src/knowledge/store.js';
import { SkillsStore, SHARED_SKILLS_KEY, sharedSkillsKeyFor, RECOMMEND_CATALOG_KEY, SKILLS_PKG_KIND, MAX_PROMPT, MAX_KNOWLEDGE, MAX_STEPS, MAX_STEP_LEN, VERSION_DIFF_PREVIEW, composeSubscribedKnowledge, buildSkillManifest, workflowComboKey, mineWorkflows, mergeSkillsInput, buildSkillReview, proposeSkillEvolution, normalizeMatchMethod, skillMatchSignature, vectorScoreFromSim, llmRelevanceScore, parseLlmPicks, parseLlmObject, SKILL_LLM_TIMEOUT_MS, SKILL_AUTOFILL_TIMEOUT_MS, packSkillsWithDegradation, type SkillMatchMethod } from '../src/skills/store.js';
import { createSkillsRouter, refreshSubscribedKnowledge, refreshAllSubscribedSkills } from '../src/skills/routes.js';
import { PersonaStore } from '../src/personas/store.js';
import { KB_MAX as KB_MAX_CHATLOG } from '../src/chatlog/executor.js';
import { ConversationStore, buildConvRecallBlock } from '../src/chat/conversations.js';
import { OutputStore } from '../src/chat/outputs.js';
import { JobsStore } from '../src/jobs/store.js';
import { resolveJobOutputRouting, deliverJobResult, deliverJobFailure, buildFireTimePrompt, EXTERNAL_CHANNELS } from '../src/jobs/executor.js';
import { ScheduledInbox } from '../src/chat/scheduled-inbox.js';
import { GatewayAccessStore, gateInbound, GATE_NOTICE } from '../src/channels/gateway-access.js';
import { KB_MAX as KB_MAX_KBTASK } from '../src/kbtask/executor.js';
import { KnowledgeVectorIndex } from '../src/knowledge/vector-store.js';
import { createKnowledgeRouter } from '../src/knowledge/routes.js';
import { Vault } from '../src/core/vault.js';
import { extractPickedPath, PICK_START, PICK_END, createKbTaskRouter } from '../src/kbtask/routes.js';
import { createMaterialsRouter } from '../src/materials/routes.js';
import { createKbCompileRouter } from '../src/kbcompile/routes.js';
import { StudioProjectStore, StudioProjectError } from '../src/studio/projects.js';
import { studioCapabilities } from '../src/studio/capabilities.js';
import { StudioAuditStore } from '../src/studio/audit.js';
import { receiveMultiFileBody, peelParamsHeader } from '../src/studio/routes.js';
import { UploadStagingStore } from '../src/uploads/staging.js';
import { createFolderUploadRouter } from '../src/uploads/routes.js';
import { createChatlogRouter } from '../src/chatlog/routes.js';
import { assertPublicEndpoint, assertAgentNavigable } from '../src/bigdata/store.js';
import { DEFAULT_USER_PERMISSIONS, adminPermissions, effectivePermissions, PERMISSION_KEYS } from '../src/auth/permissions.js';
import { AccountStore, toPublicAccount } from '../src/auth/accounts.js';
import { toPublicUser, AuthService } from '../src/auth/service.js';
import { TokenStore } from '../src/auth/tokens.js';
import { attachAuth, getAuth, denyWhenImpersonating, auditImpersonation } from '../src/auth/middleware.js';
import { createUsersRouter, mergePermissionPatch } from '../src/users/routes.js';
import { createAdminRouter } from '../src/admin/routes.js';
import { createBrowserRouter } from '../src/browser/routes.js';
import { HarvestStore } from '../src/browser/harvest.js';
import { buildProviders, buildCodingProviders, chooseProvidersForTurn, pickCodingRoutingText, buildHarnessContext, resolvePlanKey, shouldReportEngineCrash, engineCrashError } from '../src/core/engine-run.js';
import { FairGate, GateAbortedError, autoEngineConcurrency, sharedEngineGate, acquireEngineSlot } from '../src/core/fair-gate.js';
import { classifyCodingTask, isCodingTask } from '../src/core/coding-intent.js';
import { preflightCodingProviders, summarizeCodingPreflight, type RunChatFn, type CodingPreflightReport } from '../src/core/coding-preflight.js';
import { isGroupChat, parseBotMessage } from '../src/channels/wecom-stream.js';
import { generateGatewayReply } from '../src/channels/gateway-reply.js';
import { stripThink } from '../src/core/text-clean.js';
import { markdownToPlain, wechatEngineFailureReply } from '../src/channels/wechat-gateway.js';
import {
  resolveLocalSaveDir,
  resolveDeliveryDir,
  localSavePhrase,
  ChatJobManager,
  parseExtractedCandidates,
  assembleAssistantReply,
  applyExtractedCandidates,
  boundedKnownTexts,
  wantsVerbatimTranscript,
  mirrorBackendChatFileToWorkspace,
  type ExtractCandidate,
} from '../src/chat/jobs.js';
import {
  MemoryStore,
  MEMORY_PKG_KIND,
  PROFILE_CONFLICT_NAME,
  BRAND_STYLE_CONFLICT_NAME,
  normalizeBrandStyle,
  isTransparentPng,
  brandLogoWarning,
  MAX_BRAND_LOGO_BYTES,
  memoryExtraFromEvent,
  groupNearDuplicates,
  type MemoryEmbedFn,
} from '../src/memory/store.js';
import { createMemoryRouter } from '../src/memory/routes.js';
import { alsoAvailableHint } from '../src/config/paths.js';
import { sweepDeliveries } from '../src/chat/deliveries-sweep.js';
import { seedForAccount, listFactoryRoles, restoreFactoryForAccount, debrandLegacyBrandContentForAccount, type SeedStores } from '../src/seed/seeder.js';
import { buildKnowledgeBlock, pickKnowledgeForChat, buildRetrievalProvenance, resolveBrandStyle, resolveLogo, resolveThreedGen } from '../src/chat/routes.js';
import { MediaTaskStore, TASK_TTL_MS, type MediaTask } from '../src/media/task-store.js';
import { MediaTaskScanner, type PollResult } from '../src/media/task-scanner.js';
// P0·知识一：通道无关知识装配纯函数的**唯一源**（网页端与外部通道共用）；sharedKeyFor 直接测真源模块。
import { sharedKeyFor, pickKnowledgeForChat as pickKnowledgeFromAssemble } from '../src/knowledge/assemble.js';
// P0·预算一：全局上下文预算仲裁纯函数（网页端与外部通道共用同一处·钉死骨架不变量）。
import { arbitrateContextBudget, DEFAULT_CONTEXT_BUDGET_CHARS } from '../src/context/budget.js';
// P0·鲁棒一：召回侧向量统一用本地固定嵌入（与对话模型解耦）——钉死模型 id / 维度为门禁。
import { EMBED_MODEL_ID, EMBED_DIM, LOCAL_EMBED_SIG, type KbEmbedding } from '../src/knowledge/embedder.js';
// 向量可切换（用户 2026-07-03）：知识库嵌入源可在内置本地与云端向量模型间切换——纯算法核与解析纯函数直测。
import * as vecCore from '../src/knowledge/vector-core.js';
import { resolveKbEmbedding } from '../src/knowledge/embedding-source.js';
// 工具/插件纳管（用户 2026-07-04·#437）：全部内置工具在插件页可见、按角色开关、恢复出厂、三处 spawn 统一下发减法名单。
import { TOOL_CATALOG, allCatalogToolIds, sanitizeUnitIds, unitsToEngineTools, type ToolRisk } from '../src/tools/catalog.js';
import { ToolSettingsStore } from '../src/tools/store.js';
import { createToolsRouter } from '../src/tools/routes.js';
import express from 'express';
import {
  TOOL_SPECS,
  editableEngineTools,
  isEditableEngineTool,
  overridesToEnginePayload,
  sanitizeOverrideFlat,
} from '../src/tools/spec.js';


// ============================================================================
// ★过程可见（2026-08-27 用户「对话窗口有的功能，外部通道都要有」）——三件套钉门禁：
//    ① envelopeOf 纯函数（过程包组装）② 实时进度表（内存态生命周期）③ 全链接线源码断言
//    （五路落库带 envelope / 进度路由 / 前端渲染思考·技能·轨迹·进度 / 气泡样式单源不回流）。
// ============================================================================
import { envelopeOf } from '../src/channels/gateway-reply.js';
import { createLiveFeeder, clearLiveSession, getLiveSession, abortLiveSession } from '../src/channels/progress.js';


// ============================================================================
// ★过程可见·复审补强（2026-08-28）：功能级断言——P0 之所以漏网，是门禁只查源码文本不验行为。
// ============================================================================
import { extractThink } from '../src/core/text-clean.js';
import { ChannelMessagesStore } from '../src/channels/messages-store.js';
import {
  listHarvestBatches,
  lastHandlerFor,
  runRouteChain,
  mockRes,
  callHandler,
  runRoute,
  C,
  ProviderTypeForTest,
  readCliSrc,
  readChatJobsSrc,
  readChatFamilySrc,
  readEngineRunSrc,
  readEngineCliSrc,
  readEngineToolsSrc,
  readChatHomeSrc,
  readAgentSrc,
  readRpaRoutesSrc,
  readStudioCoreSrc,
  readModelManagerSrc,
  readSkillsPanelSrc,
  readStudioEditorSrc,
  readScreencutSrc,
  readWechatGatewaySrc,
  readStudioRoutesSrc,
  readSkillsStoreSrc,
  withTestEnv,
  writeJobFile,
  gateFlush,
  FxRole,
  buildSeedFixture,
  mkSeedStores,
  expertWs,
  FX_V1,
  withSeedDir,
  FX_BRANDED,
  FX_GENERIC,
  BRAND_MEM_TEXTS,
  BRAND_SOFTEN_OLD,
  BRAND_SOFTEN_NEW,
  BRAND_KB_TITLES,
  injectBrandLegacy,
  FX_AGG,
  FX_CHIEF_KB_V1,
  FX_6E,
  FX_6D,
  brandTestPng,
  brandTestPngWithTrns,
  brandTestPngSized,
  callMw,
  authOf,
  ENGINE_TOOLS_2026_07_04,
  liveEngineModelTools,
  cssDecls,
  readThemes,
  themeContrast,
} from './regression-helpers.js';

function requiredClip(project: Project, id: string): Clip {
  const hit = findClip(project, id);
  assert.ok(hit, `未找到时间线片段 ${id}`);
  return hit.clip;
}

function requiredTextTrack(project: Project) {
  const track = project.tracks.find((t) => t.kind === 'text');
  assert.ok(track, '项目中缺少预期的字幕轨');
  return track;
}

// —— 2026-08-22 时延收口：历史图片每条消息重读盘+重编 base64 是白耗时 → 按「路径+大小+mtime」指纹缓存。
//    钉死：缓存命中结果逐字节一致；文件变了指纹失效自动重读（绝不给模型看旧图）；无媒体库/外链不动。
test('历史图片内联缓存：同图结果一致、文件变了自动重读新内容、无媒体库原样不动', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-inlineimg-'));
  try {
    const media = new MediaStore(dir);
    const rel = path.join('u1', 'img', 'x.png');
    const abs = path.join(media.directory, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from('PNG-A-content'));
    const url = '/api/media/' + rel.split(path.sep).join('/');
    const { inlineMessageImages } = await import('../src/chat/routes.js');
    type Msg = { role: string; content: string; images: string[] };
    const mk = (): Msg[] => [{ role: 'user', content: '看图', images: [url] }];

    const m1 = mk();
    inlineMessageImages(m1 as never, media);
    const v1 = m1[0].images[0];
    assert.ok(v1.startsWith('data:image/png;base64,'), '同源媒体图应内联为 data URL');
    assert.ok(v1.includes(Buffer.from('PNG-A-content').toString('base64')), '内联内容应是盘上的图');

    const m2 = mk();
    inlineMessageImages(m2 as never, media);
    assert.equal(m2[0].images[0], v1, '同一张图二次发送：指纹命中缓存、结果逐字节一致');

    fs.writeFileSync(abs, Buffer.from('PNG-B-different-content')); // 文件被改写（大小变）→ 指纹必须失效
    const m3 = mk();
    inlineMessageImages(m3 as never, media);
    assert.ok(
      m3[0].images[0].includes(Buffer.from('PNG-B-different-content').toString('base64')),
      '文件变了必须重读新内容（绝不给模型看旧图）',
    );

    const m4 = mk();
    inlineMessageImages(m4 as never, undefined);
    assert.equal(m4[0].images[0], url, '无媒体库 → 原值不动（绝不阻断对话）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 血泪（18 篇 §4 空图防线 / §6 路径白名单）——
test('MediaStore 拒绝过小空图、放行正常图并能反解回根内真实路径', () => {
  delete process.env.OWLAGENT_FILES_ROOT; // 用 appDataRoot/files 作根，结果可预期
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mediastore-'));
  try {
    const store = new MediaStore(appRoot);
    assert.equal(MIN_IMAGE_BYTES, 1024, '空图门槛常量不应被悄悄改动');

    // 过小图（100 字节解码后）→ 必须拒存
    const tiny = Buffer.alloc(100, 1).toString('base64');
    assert.throws(() => store.save('u-test', tiny, 'image/png'), /拒绝存盘|过小/);

    // 正常图（2048 字节）→ 落盘、返回同源相对 URL，并能反解回真实文件
    const big = Buffer.alloc(2048, 7).toString('base64');
    const url = store.save('u-test', big, 'image/png');
    assert.match(url, /^\/api\/media\/u-test\/images\/.+\.png$/);
    const back = store.resolveUrlToPath(url);
    assert.ok(back && fs.existsSync(back), '正常 URL 应反解回真实文件');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('MediaStore 阻止目录穿越（../ 指向根外真实文件也必须拒）', () => {
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-trav-'));
  try {
    const store = new MediaStore(appRoot);
    // 在根（appRoot/files）之外放一个真实文件
    fs.writeFileSync(path.join(appRoot, 'outside.txt'), 'secret');
    const back = store.resolveUrlToPath('/api/media/../outside.txt');
    assert.equal(back, null, '穿越到根外即便目标文件真实存在，也必须拒绝');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// ★同内容硬链接去重（2026-08-30·真机 67GB 图片库体检后落地）：同一份字节只存一份（.content/<hash>），
//   每次落库仍 link 出独立 uuid 名——磁盘一份、名字独立、删除互不牵连（删 A 条不影响 B 条同内容引用）。
//   真机收益场景：PPT 缓存命中重做（同背景图反复落库）、改图原图重传、外部通道消息重投来图。
test('MediaStore 同内容去重：一份字节·独立名字·删除互不牵连', () => {
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-dedup-'));
  try {
    const store = new MediaStore(appRoot);
    const png = Buffer.concat([Buffer.alloc(2048, 9), Buffer.from([1, 2, 3])]).toString('base64');
    const urlA = store.save('u-dedup', png, 'image/png');
    const urlB = store.save('u-dedup', png, 'image/png'); // 同内容第二次落库（如 PPT 缓存命中重做）
    assert.notEqual(urlA, urlB, '两次落库仍是两个独立 URL（各条消息引用各的名字）');
    const pA = store.resolveUrlToPath(urlA)!;
    const pB = store.resolveUrlToPath(urlB)!;
    assert.ok(fs.existsSync(pA) && fs.existsSync(pB), '两个名字的文件都在');
    // 一份字节：.content 内容库里只有一个 hash 文件，且两个名字与它同 inode（硬链接·nlink≥3 含内容库原件）
    const contentDir = path.join(path.dirname(pA), '.content');
    const hashes = fs.readdirSync(contentDir).filter((h) => !h.endsWith('.tmp'));
    assert.equal(hashes.length, 1, '同内容只存一份字节');
    const nlink = fs.statSync(pA).nlink;
    assert.ok(nlink >= 3, `硬链接生效（nlink=${nlink}≥3：两个名字+内容库原件·磁盘只占一份空间）`);
    // 删除互不牵连：删 A 的 URL，B 仍存在可读（同内容共享字节但名字独立——对话记录不裂图）
    const del = store.deleteByUrl('u-dedup', urlA);
    assert.ok(del.ok && del.deleted, '按 URL 删除 A 成功');
    assert.ok(!fs.existsSync(pA), 'A 文件已删');
    assert.ok(fs.existsSync(pB) && fs.statSync(pB).size > 0, 'B（同内容另一名字）完好可读——绝不牵连');
    // 不同内容 → 内容库两份（去重判据是内容·不误伤不同图）
    const other = store.save('u-dedup', Buffer.alloc(2048, 11).toString('base64'), 'image/png');
    assert.ok(fs.existsSync(store.resolveUrlToPath(other)!), '不同内容照常落库');
    assert.equal(fs.readdirSync(contentDir).filter((h) => !h.endsWith('.tmp')).length, 2, '不同内容各存一份');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— ★T132 媒体去重的「时间语义」（2026-09-05）：同内容去重走的是**硬链接**，mtime/ctime 都是 inode 级、
//    **所有名字共享**——今天 link 出来的新名字会顶着 30 天前的时间戳。后果实打实：
//    ①「把刚做的发我微信」挑中的是同内容的**老图**；②刚生成的成品被清理面板判成 30 天前的过期货。
//    修法＝给每个「名字」配一份 0 字节的出生戳旁车 <磁盘名>.t（自身 mtime＝这个名字诞生的时刻），
//    出生时刻＝max(文件 mtime, 旁车 mtime)。下面第一条断言先把 bug 本身钉出来（证明不是臆想的）。
test('T132 去重时间语义：旧字节 link 出的新名字按「出生时刻」算，findLatest 挑得中刚做好的那份', () => {
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-bornat-'));
  try {
    const store = new MediaStore(appRoot);
    const png = Buffer.alloc(2048, 7).toString('base64');
    const urlA = store.save('u-born', png, 'image/png');
    const pA = store.resolveUrlToPath(urlA)!;
    const old = new Date(Date.now() - 30 * 86400000);
    fs.utimesSync(pA, old, old); // 把这份**字节**推到 30 天前（inode 级，内容库副本同步变老）
    const urlB = store.save('u-born', png, 'image/png'); // 同内容第二次落库 → 去重命中、走 linkSync
    const pB = store.resolveUrlToPath(urlB)!;

    // ① bug 本身：新名字的 mtime 真就是 30 天前（这条红了说明去重实现变了，本卡的前提要重估）
    const ageDaysByMtime = (Date.now() - fs.statSync(pB).mtimeMs) / 86400000;
    assert.ok(ageDaysByMtime > 29, '硬链接让新名字继承了旧 mtime（实测 ' + ageDaysByMtime.toFixed(1) + ' 天前）——这正是要修的坑');
    // ② 出生戳旁车：0 字节、就在主文件旁边
    assert.ok(fs.existsSync(pB + '.t'), '去重命中必须给新名字盖出生戳旁车');
    assert.strictEqual(fs.statSync(pB + '.t').size, 0, '出生戳是空文件，不占空间');
    assert.ok(!fs.existsSync(pA + '.t'), '首次落库（没走去重）不必盖旁车——文件自身 mtime 就是对的');
    // ③ bornAt：A 老 B 新
    assert.ok(Date.now() - store.bornAt(pB) < 60_000, 'B 的出生时刻＝刚才');
    assert.ok((Date.now() - store.bornAt(pA)) / 86400000 > 29, 'A 的出生时刻仍是 30 天前');
    // ④ 核心验收：「把刚做的发我微信」挑中的必须是刚 link 出来的那份
    assert.strictEqual(store.findLatest('u-born')!.diskPath, pB, 'findLatest 按出生时刻挑，挑中新名字而不是同内容的老图');
    // ⑤ 零牵连：A 照样取得到、字节完整
    assert.ok(store.resolveByUrl('u-born', urlA)?.diskPath === pA && fs.statSync(pA).size === 2048, 'A 一字未动');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— ★T132 内容库回收：删掉最后一个名字之后，.content 里那份字节副本也要真回收掉，
//    否则「删了一堆文件却一点空间没腾出来」——面板报的 freedBytes 就是谎报。
//    安全底线：只要还有**任何**一个名字在用这份字节，副本一个字节都不许动。
test('T132 内容库回收：删到最后一个名字才回收内容副本，删一次仍在（绝不牵连还在用的字节）', () => {
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-reclaim-'));
  try {
    const store = new MediaStore(appRoot);
    const png = Buffer.alloc(2048, 5).toString('base64');
    const urlA = store.save('u-rec', png, 'image/png');
    const urlB = store.save('u-rec', png, 'image/png');
    const pA = store.resolveUrlToPath(urlA)!;
    const pB = store.resolveUrlToPath(urlB)!;
    const contentDir = path.join(path.dirname(pA), '.content');
    const hashes = () => fs.readdirSync(contentDir).filter((h) => !h.endsWith('.tmp'));
    assert.strictEqual(hashes().length, 1, '同内容只存一份字节');

    // 删第一个名字：B 还在用这份字节 → 内容副本**必须**还在（宁可漏回收，绝不误删）
    assert.ok(store.deleteByUrl('u-rec', urlA).deleted);
    assert.strictEqual(hashes().length, 1, '还有名字在用 → 内容副本一个字节不动');
    assert.ok(fs.existsSync(pB), 'B 完好');

    // 删最后一个名字：这份字节再没人用了 → 副本连同出生戳旁车一起清干净
    assert.ok(store.deleteByUrl('u-rec', urlB).deleted);
    assert.strictEqual(hashes().length, 0, '最后一个名字删掉 → 内容副本真回收，磁盘是真腾出来了');
    assert.ok(!fs.existsSync(pB) && !fs.existsSync(pB + '.t'), '主文件与出生戳旁车都不留孤儿');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— ★T132 内容库孤儿扫除：进程被杀/断电漏 link、老版本删文件时还没有回收逻辑、绕过 deleteByUrl 的直删——
//    都会在 .content 里留下「再没有任何名字引用」的字节（nlink===1）。那才是真垃圾，启动期全库扫一遍收掉。
test('T132 内容库孤儿扫除：无名字引用的副本清零、还在用的绝不动、刚落库的留竞态缓冲', () => {
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-sweep-'));
  try {
    const store = new MediaStore(appRoot);
    const mk = (fill: number) => store.save('u-sw', Buffer.alloc(2048, fill).toString('base64'), 'image/png');
    // X：两个名字被**绕过 deleteByUrl** 直删（模拟老版本 / 断电漏网）→ 副本成孤儿
    const x1 = mk(1);
    const x2 = mk(1);
    fs.unlinkSync(store.resolveUrlToPath(x1)!);
    fs.unlinkSync(store.resolveUrlToPath(x2)!);
    // Y：名字还在用 → 副本绝不许动
    const y = mk(2);
    const pY = store.resolveUrlToPath(y)!;
    const contentDir = path.join(path.dirname(pY), '.content');
    assert.strictEqual(fs.readdirSync(contentDir).length, 2, '此刻内容库有 X（已成孤儿）与 Y（还在用）两份');
    // 竞态缓冲测试里显式关掉（真机默认 60s）
    const swept = store.sweepOrphanContent(undefined, { minAgeMs: 0 });
    assert.strictEqual(swept.files, 1, '只回收孤儿那一份');
    assert.ok(swept.bytes >= 2048, '如实回报释放的字节');
    assert.strictEqual(fs.readdirSync(contentDir).length, 1, 'Y 的副本还在——还有名字撑着，一个字节不许动');
    assert.ok(fs.existsSync(pY) && fs.statSync(pY).size === 2048, 'Y 的文件完好可读');
    // 再造一个刚出生的孤儿：默认 60s 缓冲下**必须**留着（躲开「rename 完还没来得及 link」的竞态窗口）
    const z = mk(3);
    fs.unlinkSync(store.resolveUrlToPath(z)!);
    assert.strictEqual(store.sweepOrphanContent().files, 0, '刚落库的副本留缓冲，绝不在竞态窗口里误删');
    // 2026-10-19（CI 假红）：这里原用 minAgeMs:0——cutoff 就是「此刻」，CI 上偶发文件 mtime 比 Date.now()
    //   还新几毫秒（虚拟机时钟同步/文件系统时间戳精度），于是被判「太新」跳过，实测 0 !== 1。
    //   给一个**负**缓冲（把 cutoff 推到 5 秒后）＝明确表达「这份就是老的、必须收」，与时序无关；
    //   产品侧语义不变（真机默认仍是 60 秒缓冲），测的仍是「过了缓冲再扫就收掉」。
    assert.strictEqual(store.sweepOrphanContent('u-sw', { minAgeMs: -5000 }).files, 1, '过了缓冲再扫（只扫该用户）才收掉');
    assert.strictEqual(fs.readdirSync(contentDir).filter((h) => !h.endsWith('.tmp')).length, 1, '扫完只剩还在用的那一份');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— ★铁律 0（本卡最容易踩的一处）：新增的 .t 旁车不能顺手把「真名就叫 x.t 的产物」判成内部文件。
//    扩展名在本 store 是**净化**不是白名单（同文件另有源码闸钉死），用户真能上传/落出 <uuid>.t；
//    只按后缀一刀切 = 这类文件发不出去也下不到 = 把本来能做到的事变成做不到。判据必须带「同目录有同名主文件」。
test('T132 铁律 0：出生戳旁车不当产物，但真名就叫 .t 的产物照常发得出、取得到、删得掉', async () => {
  delete process.env.OWLAGENT_FILES_ROOT;
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-borniron-'));
  try {
    const store = new MediaStore(appRoot);
    const png = Buffer.alloc(2048, 9).toString('base64');
    store.save('u-t', png, 'image/png');
    const urlB = store.save('u-t', png, 'image/png'); // 去重命中 → 生成 <uuid>.png.t 旁车
    const pB = store.resolveUrlToPath(urlB)!;
    assert.ok(fs.existsSync(pB + '.t'), '前提：出生戳旁车已生成');
    // ① 真旁车（同目录有同名主文件）：不当产物
    assert.strictEqual(store.resolveByUrl('u-t', urlB + '.t'), null, '出生戳旁车不可被当产物取出（0 字节发出去就是坏文件）');
    assert.strictEqual(store.deleteByUrl('u-t', urlB + '.t').ok, false, '出生戳旁车不可被当产物删');
    assert.ok(!store.findLatest('u-t')!.diskPath.endsWith('.t'), 'findLatest 绝不挑中出生戳旁车');
    // ② 真产物就叫 .t（没有同名主文件兄弟）：一切照旧，能力一点没少
    const r = await store.saveStream('u-t', Readable.from([Buffer.alloc(4096, 4)]), { name: 'notes.t' });
    assert.ok(r.url.endsWith('.t'), '前提：落盘名就是 <uuid>.t');
    assert.ok(!fs.existsSync(r.diskPath.slice(0, -2)), '前提：它没有同名主文件兄弟——不是任何东西的旁车');
    assert.ok(store.resolveByUrl('u-t', r.url)?.diskPath === r.diskPath, '真名叫 .t 的产物照常按 URL 取得到');
    assert.strictEqual(store.findLatest('u-t')!.diskPath, r.diskPath, '真名叫 .t 的产物照常能被「把刚做的发我微信」选中');
    assert.ok(store.deleteByUrl('u-t', r.url).deleted, '真名叫 .t 的产物照常删得掉');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 完成话术·图片/扫描PDF识别战果（2026-07-22 图片→markdown）：识图转录的图片/扫描型PDF也要露在「知识库已生成」那句；
//    都是 0 就半个字不提（绝不谎报）；与 .dat 战果可同句共存。
test('整理成知识库·完成话术：图片/扫描PDF识别战果如实露出、为零不提', () => {
  const withImg = buildKbCompileDoneMessage({ fileName: '销售知识库.docx', imgDescribed: 12, scanpdfRecognized: 2 });
  assert.ok(withImg.includes('12 张图片'), '识别成文字稿的图片要点名张数');
  assert.ok(withImg.includes('2 份扫描型 PDF'), '逐页转录的扫描 PDF 要点名份数');
  assert.ok(withImg.includes('进了这本知识库'), '要点清这些内容是进了知识库（与 .dat 救回进「图片」夹不同落点，不混淆）');

  const zero = buildKbCompileDoneMessage({ fileName: '产品知识库.docx', imgDescribed: 0, scanpdfRecognized: 0 });
  assert.ok(!zero.includes('图片') && !zero.includes('扫描'), '没识别任何图片/扫描件就一个字都别提（绝不谎报）');

  const both = buildKbCompileDoneMessage({ fileName: 'x.docx', datRecovered: 3, imgDescribed: 5 });
  assert.ok(both.includes('3 张') && both.includes('5 张图片'), '.dat 还原与图片识别战果同句共存、各说各的落点');
});

// —— 串接管道铁律·下游交付那条「类型」链（需求文档 5e·「下游入口绝不能把上游产出拒之门外」）：交付落盘必须**类型无关**、能接任意扩展名 ——
//    新上游产出：命令输出再大也绝不丢（引擎 run_command 超预算时把完整 stdout+stderr 另存，并吐一张 `side.file` 下载卡片，ext='log'、mime='text/plain'）。
//    这张卡片走的是 make_document 同一条下游管道：引擎 {type:'file',b64} → jobs.ts handleLine → media.saveFileB64 落盘 → 只把小 URL 发前端出下载卡。
//    可此前**所有** side.file 都是 office/pdf（docx/pptx/xlsx/pdf），从没有人钉过「非文档扩展名也能落盘交付」。
//    若哪天有人把交付落盘「收紧成只认文档类型」（白名单 ext、或写死 'docx'），命令输出那张 .log 卡片就会被悄悄丢/落错类型、用户下不到——而没有任何测试会红。
//    这条把「下游交付落盘是**类型无关**的」钉死：① jobs.ts 落盘用 `ev.ext || 'bin'`（带上卡片自己的扩展名、不写死文档类型）；
//    ② store.saveFileB64 的 safeExt 是**净化**(sanitize)而非**白名单**(allow-list)——`(ext||'bin').toLowerCase().replace(/[^a-z0-9]/g,'')`，任何扩展名都放行、只去非法字符。
//    （只读两端源码比对字面量·不碰运行中产品·零行为改——把 5e 从「字数/大小」链延伸到「交付类型」链：守的是「上游能产出的，下游必须接得住」）
test('串接管道铁律·交付类型链：下游文件落盘必须类型无关(ev.ext||bin + sanitize 非白名单)，否则命令输出 .log 下载卡被悄悄丢', () => {
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  const storeSrc = fs.readFileSync(new URL('../src/media/store.ts', import.meta.url), 'utf8');
  // ① jobs.ts handleLine：file 事件落盘带上**卡片自己的扩展名**、缺省才退 'bin'——绝不写死成文档类型。
  //    （允许 saveFileB64 调用里 profileDir/b64 参数间有任意空白，只钉 `ev.ext || 'bin'` 这段「类型无关」的核心。）
  assert.ok(
    /saveFileB64\([\s\S]{0,80}?ev\.ext\s*\|\|\s*'bin'/.test(jobsSrc),
    "jobs.ts handleLine 落盘必须用 `saveFileB64(…, ev.ext || 'bin', …)`（带卡片自己的扩展名、类型无关）——" +
      '若被改成写死 docx/或只认文档白名单，命令输出那张 .log 下载卡就会落错类型/被丢，用户下不到完整输出（5e：上游能产出的下游必须接得住）',
  );
  // ② 落盘只要求 `type==='file' && b64`，不在落盘前按扩展名设卡（任意类型的 file 事件都落）。
  assert.ok(
    /ev\.type === 'file' && \(ev\.b64 \|\| ev\.source_path\)/.test(jobsSrc),
    "jobs.ts 落盘条件应同时接受小文件 b64 与工作区内大文件 source_path；不挑扩展名，且大文件入库前必须校验真实路径",
  );
  // ③ store.saveFileB64 的 safeExt 是**净化**非**白名单**：任何扩展名都放行、只去非法字符并限长。
  assert.ok(
    /const\s+safeExt\s*=\s*\(ext\s*\|\|\s*'bin'\)\.toLowerCase\(\)\.replace\(\/\[\^a-z0-9\]\/g,\s*''\)/.test(storeSrc),
    "store.saveFileB64 的 safeExt 必须是 `(ext||'bin').toLowerCase().replace(/[^a-z0-9]/g,'')` 这种**净化**写法（任何扩展名放行）——" +
      '若被改成 ext 白名单（只许 docx/pptx/xlsx/pdf），.log 等非文档交付物会被拒，命令输出下载卡失效（5e 交付类型链红线）',
  );
  // ④ 兜底确认扫到了真代码（防正则没匹配到却假绿）：两份源码都得读到非空。
  assert.ok(jobsSrc.length > 500 && storeSrc.length > 500, '应读到 jobs.ts 与 store.ts 的真实源码（非空）——读空了说明路径错位，本闸形同虚设');
});

// —— 各类文件「文字/图片」都要识别（用户 2026-06-20 真机：上传 1.pdf 要翻译，模型却说"读不到"、跑去硬盘乱找、还让他重新上传）——
//    引擎能把 office 文档(docx/pptx/xlsx 都是 zip)里的内嵌图片拆出来当图看，但前提是「原始字节(dataUrl)」要随消息发到引擎。
//    ChatHome.vue 的发送映射原先「只要抽出了文字(docx/xlsx mammoth/XLSX)就把 dataUrl 丢掉(防臃肿)」——于是 Word/Excel 的内嵌图片永远到不了引擎、被悄悄丢。
//    修复＝拆成两版：存储/显示版仍精简(防 localStorage 臃肿)，发送版对 office 图片文档(docx/pptx/xlsx)即便已抽文字也保留原始字节(isOfficeImgDoc 豁免)、只带在本轮。
//    这条把「office 文档发送时不丢原始字节」钉死：日后谁把发送映射又改回无条件丢 dataUrl（用户那个 bug 重演、图片又没了），跑一次 npm test 立刻红。
//    （只读前端 .vue 源码比对·不碰运行中产品·零行为改）
test('各类文件识别·发送链：office 文档(docx/pptx/xlsx)即便已抽出文字也要保留原始字节发给引擎（否则内嵌图片被丢）', () => {
  const fe = readChatHomeSrc();
  // （2026-08-23 附件管线拆出后，类型集合随 classify 平移到 utils/attachments.ts；发送映射仍留在 ChatHome.vue——两头都钉，检查强度不变）
  const fa = fs.readFileSync(new URL('../../frontend/src/utils/attachments.ts', import.meta.url), 'utf8');
  // ① 引擎能拆内嵌图的 office 类型集合在前端声明完整（docx/pptx/xlsx）
  const mSet = /const\s+OFFICE_IMG_EXT\s*=\s*new\s+Set\(\[([^\]]*)\]\)/.exec(fa);
  assert.ok(
    mSet,
    'utils/attachments.ts 里应有 `const OFFICE_IMG_EXT = new Set([...])`（可拆内嵌图的 office 类型）——找不到说明改了名/挪了地方，本闸需同步',
  );
  for (const ext of ['docx', 'pptx', 'xlsx']) {
    assert.ok(
      mSet![1].includes(`'${ext}'`),
      `OFFICE_IMG_EXT 必须含 '${ext}'：少一类，这类文档的内嵌图片就发不到引擎、被悄悄丢（用户：文字/图片都要识别）`,
    );
  }
  // ①补充：拆出的管线里 office 即便抽出文字也要读原始字节（classify 内 `f.size <= MAX_FILE_BYTES) raw = await readDataUrl(f)`）
  assert.ok(
    /f\.size\s*<=\s*MAX_FILE_BYTES\)\s*raw\s*=\s*await\s*readDataUrl\(f\)/.test(fa),
    'utils/attachments.ts 的 classify 必须给 office 文档带原始字节（超限才只给 text）——丢了内嵌图片就到不了引擎',
  );
  // ② 发送映射里 office 文档对「丢 dataUrl」有豁免——即 `!isOfficeImgDoc(` 用在 dataUrl 判定中。
  //    存储版可以丢字节防臃肿，发送版绝不能对 office 丢——这正是用户那个 bug 的根因处。
  const mSend = /dataUrl:\s*a\.text\s*&&\s*!isOfficeImgDoc\([^)]*\)\s*\?\s*undefined\s*:\s*a\.dataUrl/.exec(fe);
  assert.ok(
    mSend,
    '发送用的 files 映射必须对 office 图片文档豁免「丢 dataUrl」（形如 `dataUrl: a.text && !isOfficeImgDoc(a.name) ? undefined : a.dataUrl`）——' +
      '若被改回无条件 `a.text ? undefined : a.dataUrl`，Word/Excel 的内嵌图片又会到不了引擎、被悄悄丢（用户 2026-06-20 那个 bug 重演）',
  );
});

// —— 改图源图注入（2026-09-01·「改刚生成的那张」）：本轮有改图意图、没有用户上传图时，后端把最近一张 AI 产出图
//    注入 assistant 消息（网页走 OutputStore·通道走 out 记录回挂），引擎 edit_image 源图解析开箱即得——
test('改图源图注入：网页（OutputStore）与通道（out 记录回挂）两路都接线，用户图在场不注入', async () => {
  const routes = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/wantsEditSource/.test(routes), '网页路由必须有改图意图判定');
  assert.ok(/outputs\.listFor\(a\.workspaceKey, \[convId\]\)/.test(routes), '网页必须走 OutputStore 取最近 AI 产出图');
  const gr = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/AI 产出图回挂/.test(gr), '通道必须有 AI 产出图回挂块');
  assert.ok(/hasUserImg/.test(gr), '通道必须在「全程有用户上传图」时不注入（用户图优先）');
  assert.ok(/rec\.direction !== 'out' \|\| rec\.kind !== 'image'/.test(gr), '通道必须只回挂 direction=out 的 AI 产出图');
});

// —— 自配生图/多模态模型·接入地址归一（用户 2026-07-02 真机踩坑：自配生图模型「怎么不生效」）——
//    根因＝用户照服务商 API 文档把**完整端点** .../v1/images/generations 整段填进「接入地址」，
//    而测连通(/models)与实际生图都按「基地址 + 端点」拼 → 拼成 .../v1/images/generations/images/generations（404、出图失败）。
//    根治＝normalizeBaseURL 把误粘的端点后缀 + 首尾空白削回基地址（.../v1）；测连通与保存都过它（见 routes.ts）。
//    谁日后删了这层归一、或让保存原样存完整端点，下面断言立刻红。
test('自配生图模型·接入地址归一：完整端点/空白/斜杠都削回基地址，绝不把 /images/generations 拼两遍', () => {
  // ① 完整生图端点 → 削回 /v1 基地址（用户那条真实配置的病根）
  assert.equal(normalizeBaseURL('https://api.lk888.ai/v1/images/generations'), 'https://api.lk888.ai/v1');
  // ② 改图端点同样削回
  assert.equal(normalizeBaseURL('https://api.lk888.ai/v1/images/edits'), 'https://api.lk888.ai/v1');
  // ③ 其它常见端点后缀（对话/语音/向量）一并削回，各类自配都不踩同一坑
  assert.equal(normalizeBaseURL('https://api.x.com/v1/chat/completions'), 'https://api.x.com/v1');
  assert.equal(normalizeBaseURL('https://api.x.com/v1/audio/speech'), 'https://api.x.com/v1');
  assert.equal(normalizeBaseURL('https://api.x.com/v1/embeddings'), 'https://api.x.com/v1');
  // ④ 首尾空白 + 末尾斜杠都能容错（真机粘贴常带）
  assert.equal(normalizeBaseURL('  https://api.lk888.ai/v1/images/generations/  '), 'https://api.lk888.ai/v1');
  assert.equal(normalizeBaseURL(' https://api.lk888.ai/v1/ '), 'https://api.lk888.ai/v1');
  // ⑤ 基地址本身不动、火山方舟等预设地址不被误削（不过度归一）
  assert.equal(normalizeBaseURL('https://api.lk888.ai/v1'), 'https://api.lk888.ai/v1');
  assert.equal(normalizeBaseURL('https://ark.cn-beijing.volces.com/api/plan/v3'), 'https://ark.cn-beijing.volces.com/api/plan/v3');
  // ⑥ 灵刻统一媒体端点（视频/音乐/语音都从这里异步出片）：完整端点/带查询串都削回基地址，
  //    否则下游拼成 .../v1/media/generate/media/generate 建任务全 404（与生图两遍是同一类坑）。
  assert.equal(normalizeBaseURL('https://api.lk666.ai/v1/media/generate'), 'https://api.lk666.ai/v1');
  assert.equal(normalizeBaseURL('https://api.lk666.ai/v1/media/status'), 'https://api.lk666.ai/v1');
  // ⑦ 用户把「查询状态」那条带 task_id 的完整地址整段粘进来，也能削回基地址
  assert.equal(normalizeBaseURL('https://api.lk666.ai/v1/media/status?task_id=abc123'), 'https://api.lk666.ai/v1');
  // ⑧ 火山方舟视频「建任务」完整端点也削回基地址（用户自述「每次都填完整地址」）——
  //    否则引擎下游拼成 .../contents/generations/tasks/contents/generations/tasks，建任务 404、出片失败。
  assert.equal(normalizeBaseURL('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks'), 'https://ark.cn-beijing.volces.com/api/v3');
  assert.equal(normalizeBaseURL('  https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/  '), 'https://ark.cn-beijing.volces.com/api/v3');
});

// —— 中转站（灵刻）媒体大模型权威目录：全量分类修正（用户 2026-07-03「配的不全、丢失太多；视频选中显示一句话说明」）——
//    根因：仅凭 id 正则对 72 个全量媒体模型会误判/漏判——实测 28/72 错，其中 24 会漏进对话页。
//    修法（5g 根治·改一处先摸全链）：媒体分类先查权威目录 relayCat，命不中再退回正则；
//    后端 relay-catalog.ts 必须与前端 data/relayCatalog.ts **同一份数据**，此测试钉死两边一致。
test('中转站媒体目录·前后端同口径 + 全量分类修正：41/96/11/4、kling-v3＝图片、viduq3/pixverse＝视频且绝不漏进对话', () => {
  // ① 目录规模与四类计数（含历史兼容型号）
  const cnt: Record<string, number> = {};
  for (const c of Object.values(RELAY_MEDIA_CAT)) cnt[c] = (cnt[c] || 0) + 1;
  assert.equal(Object.keys(RELAY_MEDIA_CAT).length, 152, '媒体模型共 152 个');
  assert.deepEqual(cnt, { image: 41, video: 96, voice: 11, music: 4 }, '四类计数＝41/96/11/4');

  // ② 后端目录必须与前端 data/relayCatalog.ts 逐条一致（同一逻辑只留一处·改一处必同步）
  // 从本测试文件（apps/backend/test/）相对定位前端目录（apps/frontend/src/data/），ESM 用 import.meta.url。
  const feText = fs.readFileSync(
    new URL('../../frontend/src/data/relayCatalog.ts', import.meta.url),
    'utf8',
  );
  const feMap: Record<string, string> = {};
  for (const m of feText.matchAll(/\{ id: "(.*?)", cat: "(.*?)", name:/g)) feMap[m[1]] = m[2];
  assert.equal(Object.keys(feMap).length, 152, '前端目录也是 152 条');
  assert.deepEqual(feMap, RELAY_MEDIA_CAT, '前后端媒体目录必须逐条一致（id→cat）');

  // ③ 正则命不中/会误判的典型：以目录为准后各归其位
  assert.equal(relayCat('kling-v3'), 'image', 'kling-v3 是图片（旧正则含 kling 会误判成视频）');
  assert.equal(relayCat('kling-v3-omni'), 'image', 'kling-v3-omni 是图片');
  assert.equal(modelFitsRole('kling-v3', 'openai-compatible', 'video'), false, 'kling-v3 不该出现在视频页');
  assert.equal(modelFitsRole('kling-v3', 'openai-compatible', 'image'), true, 'kling-v3 应出现在生图页');
  for (const v of ['viduq3', 'pixverse-v6-shouweizhen', 'omni-flash', 'wan2.7-cankaosheng', 'happyhorse-r2v']) {
    assert.equal(relayCat(v), 'video', `${v} 是视频`);
    assert.equal(modelFitsRole(v, 'openai-compatible', 'video'), true, `${v} 应出现在视频页`);
    // 关键回归：旧正则命不中这些 id → 会被当成通用对话模型漏进对话页；现按目录一律排除
    assert.equal(modelFitsRole(v, 'openai-compatible', 'chat'), false, `${v} 绝不漏进对话页`);
    assert.equal(modelFitsRole(v, 'openai-compatible', 'coding'), false, `${v} 绝不漏进编程页`);
  }
  // ④ 语音/音乐归类正确，且都不混进对话
  assert.equal(modelFitsRole('doubao-tts-2.0', 'openai-compatible', 'voice'), true, 'doubao-tts＝语音');
  assert.equal(modelFitsRole('suno-v4.5', 'openai-compatible', 'music'), true, 'suno＝音乐');
  assert.equal(modelFitsRole('music-2.5+', 'openai-compatible', 'chat'), false, '音乐模型不混进对话');
  // ⑤ pickRoleModel 对含中转站全量模型的服务商能挑对（视频页第一个视频模型、生图页第一个生图模型）
  const relayProvider = { type: 'openai-compatible', models: Object.keys(RELAY_MEDIA_CAT) };
  assert.equal(relayCat(pickRoleModel(relayProvider, 'image')!), 'image', 'pickRoleModel(image) 命中的确是图片');
  assert.equal(relayCat(pickRoleModel(relayProvider, 'video')!), 'video', 'pickRoleModel(video) 命中的确是视频');
  // ⑥ 非中转站模型不受影响（relayCat 返回 undefined，仍走正则兜底）——零回归
  assert.equal(relayCat('deepseek-chat'), undefined, '非中转站模型不在目录内');
  assert.equal(modelFitsRole('deepseek-chat', 'openai-compatible', 'chat'), true, '非中转站对话模型照常');
  assert.equal(modelFitsRole('seedream-3', 'openai-compatible', 'image'), true, '非中转站 seedream 仍走正则＝生图');

  // ⑦ 生3D（用户 2026-07-10「生图页分平面图 / 3D图」）：火山方舟已上线、经官方文档核实的豆包 Seed3D
  //    （doubao-seed3d-1-0-250928，图生3D）归 threed；THREED_RE 另认 hyper3d / hitem3d / tripo3d / hunyuan3d
  //    等 3D 家族名（用户若从别家配了 3D 模型也归对页），且绝不漏进平面图 / 视频 / 对话 / 编程——
  //    3D 产物是 .glb 模型，走文件下载卡交付，与平面图/视频完全两回事。
  for (const t of ['doubao-seed3d-1-0-250928', 'hyper3d-gen2', 'hitem3d-1.0', 'tripo3d-v2', 'hunyuan3d-2']) {
    assert.equal(modelFitsRole(t, 'openai-compatible', 'threed'), true, `${t} 应出现在「3D图」页`);
    assert.equal(modelFitsRole(t, 'openai-compatible', 'image'), false, `${t} 绝不漏进「平面图」页（3D 不是平面图）`);
    assert.equal(modelFitsRole(t, 'openai-compatible', 'video'), false, `${t} 绝不漏进视频页`);
    assert.equal(modelFitsRole(t, 'openai-compatible', 'chat'), false, `${t} 绝不漏进对话页`);
    assert.equal(modelFitsRole(t, 'openai-compatible', 'coding'), false, `${t} 绝不漏进编程页`);
  }
  // 反向零回归：平面图 seedream / 视频 seedance 绝不被误判成 3D（THREED_RE 只认 seed3d/hyper3d/hitem3d，不吃 seedream/seedance 的 seed）
  assert.equal(modelFitsRole('doubao-seedream-5.0-lite', 'openai-compatible', 'threed'), false, 'seedream＝平面图·绝不混进 3D');
  assert.equal(modelFitsRole('doubao-seedance-1.5-pro', 'openai-compatible', 'threed'), false, 'seedance＝视频·绝不混进 3D');
  // pickRoleModel：火山方舟一把密钥同时具备对话/生图/视频/3D——挑 3D 命中 seed3d，挑生图仍命中 seedream（3D 不抢占平面图）
  const volces3d = { type: 'openai-compatible', models: ['glm-5.2', 'doubao-seedream-5.0-lite', 'doubao-seedance-1.5-pro', 'doubao-seed3d-1-0-250928'] };
  assert.equal(pickRoleModel(volces3d, 'threed'), 'doubao-seed3d-1-0-250928', 'pickRoleModel(threed) 命中 3D 模型');
  assert.equal(pickRoleModel(volces3d, 'image'), 'doubao-seedream-5.0-lite', 'pickRoleModel(image) 仍命中 seedream（3D 不抢占平面图）');
  assert.equal(pickRoleModel({ type: 'openai-compatible', models: ['deepseek-chat'] }, 'threed'), undefined, '无 3D 模型 → undefined（不硬塞）');
});

// —— 中转站多模态「全面参数配置 + 选中即备注功能用法」（用户 2026-07-03「把多模态大模型的所有功能都配置进去」）——
//    选中某媒体模型（生图/视频/语音/音乐）→ 取回平台完整功能与参数定义（schema）供备注用法 + 渲染参数面板；用户设的值按 providerId→modelId 各存各的，
//    下发时挂成 userParams 随媒体连接流到引擎（引擎读 cfg.userParams 叠进平台请求体）。下列门禁钉死：
//    ①存取往返、只留基本类型（对象/数组/null/空键一律丢，引擎再按 schema 二次校验，绝不发会被平台拒的参数）②空对象＝清除且不留空壳
//    ③resolveRole 带回 providerId（用途指派路径也能定位该模型的参数）④后端接线单点收口：四路 resolver 全经 attachMediaParams 挂 userParams
//    ⑤两端点（/media-schema 取定义、/media-params 落库）在、engine-run 用 gotResult 独立标记绝不把合法 null 误判成错。谁日后拆散单点、丢 providerId、或把 null 当错，跑 npm test 立刻红。
test('中转站媒体全面参数·存取往返 + 只留基本类型 + 空即清除不留空壳（用户 2026-07-03「把多模态大模型的所有功能都配置进去」）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mediaparams-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const p = models.upsertProvider('wang', { type: 'openai-compatible', name: '灵刻', baseURL: 'https://api.lk888.ai/v1', models: ['doubao-tts-2.0', 'kling-v3'], apiKey: 'KEY-LK' });
    // 没存过 → undefined（引擎按平台默认推断，零回归）
    assert.equal(models.getMediaParams('wang', p.id, 'doubao-tts-2.0'), undefined, '没存过 → undefined（引擎按平台默认，零回归）');
    // 存一组参数（混入对象/数组/null/空键，应被清洗掉，只留字符串/数字/布尔）
    models.setMediaParams('wang', p.id, 'doubao-tts-2.0', {
      voice: 'zhixiaobai', speed: 1.2, stream: true, bad_obj: { a: 1 }, bad_arr: [1, 2], bad_null: null, '': 'emptykey',
    });
    assert.deepEqual(models.getMediaParams('wang', p.id, 'doubao-tts-2.0'), { voice: 'zhixiaobai', speed: 1.2, stream: true }, '只保留基本类型值，对象/数组/null/空键一律丢弃（引擎侧再按 schema 二次校验）');
    // 真落盘、换实例仍读得到（读盘热路径）
    const models2 = new ModelStore(appRoot, vault);
    assert.deepEqual(models2.getMediaParams('wang', p.id, 'doubao-tts-2.0'), { voice: 'zhixiaobai', speed: 1.2, stream: true }, '真写进 models.json、换实例仍读得到');
    // 各模型各存各的、互不干扰
    models.setMediaParams('wang', p.id, 'kling-v3', { aspect_ratio: '16:9' });
    assert.deepEqual(models.getMediaParams('wang', p.id, 'kling-v3'), { aspect_ratio: '16:9' }, 'kling-v3 独立存');
    assert.deepEqual(models.getMediaParams('wang', p.id, 'doubao-tts-2.0'), { voice: 'zhixiaobai', speed: 1.2, stream: true }, 'doubao 不受影响');
    // 空对象＝清除该模型这条；同服务商还有 kling-v3，服务商层仍在
    models.setMediaParams('wang', p.id, 'doubao-tts-2.0', {});
    assert.equal(models.getMediaParams('wang', p.id, 'doubao-tts-2.0'), undefined, '空对象＝清除该模型这条');
    assert.deepEqual(models.getMediaParams('wang', p.id, 'kling-v3'), { aspect_ratio: '16:9' }, '同服务商其它模型仍在');
    // 再清掉最后一个 → mediaParams 键一并删掉、绝不留空壳（models.json 保持精简）
    models.setMediaParams('wang', p.id, 'kling-v3', {});
    const raw = JSON.parse(fs.readFileSync(path.join(appRoot, 'models.json'), 'utf-8')) as { users: Record<string, Record<string, unknown>> };
    assert.equal('mediaParams' in raw.users['wang'], false, '全部清空后 mediaParams 键被删掉，绝不留空壳');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('中转站媒体全面参数·resolveRole 带回 providerId（供按 providerId→modelId 取该模型存过的参数、闭环定位）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-role-pid-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const p = models.upsertProvider('wang', { type: 'openai-compatible', name: '灵刻', baseURL: 'https://api.lk888.ai/v1', models: ['doubao-tts-2.0'], apiKey: 'KEY-LK' });
    models.setRole('wang', 'voice', p.id, 'doubao-tts-2.0');
    const r = models.resolveRole('wang', 'voice');
    assert.ok(r, 'resolveRole 命中');
    assert.equal(r!.providerId, p.id, 'resolveRole 必带回 providerId（用途指派路径也能定位到该模型的媒体参数）');
    assert.equal(r!.model, 'doubao-tts-2.0');
    // 存了参数 → 能按 resolveRole 带回的 providerId+model 取回（这正是后端 attachMediaParams 走的路）
    models.setMediaParams('wang', p.id, 'doubao-tts-2.0', { voice: 'zhixiaobai' });
    assert.deepEqual(models.getMediaParams('wang', r!.providerId, r!.model), { voice: 'zhixiaobai' }, '按 resolveRole 的 providerId+model 取回参数（端到端定位闭环）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// 六路直连、参数与回落的真实选择由 unit/media-routing.test.ts 覆盖。

test('中转站媒体全面参数·后端端点与引擎桥源码闸（models/routes + engine-run）：两端点在、走 runEngineMediaSchema/setMediaParams、gotResult 不把 null 误判为错', () => {
  const routes = fs.readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /r\.post\('\/media-schema'/, '/media-schema 端点存在（取平台完整功能与参数定义供备注用法）');
  assert.match(routes, /r\.post\('\/media-params'/, '/media-params 端点存在（存该模型的全面参数）');
  assert.match(routes, /runEngineMediaSchema\(/, '/media-schema 调 runEngineMediaSchema 去问平台');
  assert.match(routes, /store\.setMediaParams\(/, '/media-params 落库到 store.setMediaParams');
  const eng = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.match(eng, /'media-schema'/, 'engine-run spawn 引擎 media-schema 子命令');
  assert.match(eng, /gotResult/, 'gotResult 独立标记：data 合法为 null（非中转站/取不到）时绝不误判成错误');
});

// —— 「全部功能与参数配置」取不到时给用户看的是实话，且能一键重试（用户 2026-07-03「怎么都没有填写上去…能否直接写上去？如果不能就去掉」）——
//    真凶＝他在跑的后端还没含这个新加的 /media-schema 路由（旧 dist）→ 请求 404 → 前端原先一律糊一句含糊话、还没法重试。
//    根治（范式·诚实）：前端把「请求本身没成（多半后端旧版本/网络）」与「平台确实没给参数」严格分开，各说各的实话，并给一个「重试」按钮——
//    后端更新/重启后一点重试就自动填上（本轮 e2e 已证 viduq3 真回 5 个参数）。谁把两种情形又糊成一句、或删掉重试，跑 npm test 立刻红。
test('中转站媒体全面参数·前端取不到时诚实分因 + 可重试源码闸（ModelManager.vue）：请求失败与平台无参数分开说、有「重试」按钮', () => {
  const mm = readModelManagerSrc(); // 合并读（媒体参数配置族 2026-08-25 拆 utils/mediacfg）
  assert.match(mm, /mediaSchemaError\s*=\s*ref<'' \| 'request' \| 'empty'>/, "有 mediaSchemaError 三态：''/请求没成 request/平台没参数 empty");
  assert.match(mm, /async function loadMediaSchema\(/, '取 schema 抽成可复用的 loadMediaSchema（供重试再调）');
  assert.match(mm, /mediaSchemaError\.value = 'request'/, '请求本身失败 → 标 request（真凶：后端旧版本没这接口/网络）');
  assert.match(mm, /mediaSchemaError\.value = 'empty'/, '请求成了但平台没参数 → 标 empty（按默认即可用）');
  // 模板：两种情形各给不同实话（request 明说「后端旧版本、更新/重启后重试」）+ 一个真能再取的重试按钮
  assert.match(mm, /mediaSchemaError === 'request'/, '模板按 request 分支给「后端多半旧版本、更新/重启后重试」的实话');
  assert.match(mm, /class="mcf-retry"/, '有「重试」按钮');
  assert.match(mm, /@click="loadMediaSchema\(/, '「重试」按钮点了真的重新去平台取（而非仅提示稍后再试）');
  // 绝不回潮成原来那句含糊的死胡同（既误导又没法重试）
  assert.doesNotMatch(mm, /可能网络暂时不通、或平台未提供可配置参数），可稍后重试；按默认参数也能正常使用。/, '不得回潮成原先含糊、无法重试的死胡同话术');
});

// —— 共享后「自动选中」各用途模型（用户 2026-07-01「被共享方要自动选择已共享好的各类模型，免得忘了选、对话窗口用不了」）——
//    autoAssignSharedRoles：共享发生后替被共享方把**还空着的**用途（对话/编程/生图/视频/语音/音乐）各挑一个生效模型填上。
//    钉死铁律：①空缺才填、绝不覆盖对方已选 ②某用途无可用模型则留空（绝不硬塞）③纯接收方无自有记录也能创建并填 ④幂等。
test('共享自动选中·空配置全用途自动填满：被共享方对话/编程/生图/视频/语音/音乐各挑一个共享模型、resolveRole 真能命中', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-auto-fill-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // wang 一个服务商里就备齐六类能力的模型（对话/生图/视频/语音/音乐各有一款）
    const w = models.upsertProvider('wang', {
      type: 'openai-compatible',
      name: '全能服务商',
      baseURL: 'https://all.example/v1',
      models: ['deepseek-chat', 'seedream-3', 'seedance-1', 'cosyvoice-v2', 'suno-v3'],
      apiKey: 'KEY-ALL',
    });
    assert.deepEqual(models.getRoles('r:role1'), {}, '前置：r:role1 一个用途都没选');
    models.shareModels('wang', ['r:role1']);
    models.autoAssignSharedRoles(['r:role1']);
    // 对话：默认服务商/模型被自动选中（取首个通用对话模型）
    const own = models.getOwnConfig('r:role1');
    assert.equal(own.defaultProvider, w.id, '对话默认服务商＝共享进来的那个');
    assert.equal(own.defaultModel, 'deepseek-chat', '对话默认模型＝首个通用对话模型（排除生图/视频/语音/音乐）');
    // 五类用途：各挑到对应专用模型
    const roles = models.getRoles('r:role1');
    assert.deepEqual(roles.coding, { providerId: w.id, model: 'deepseek-chat' }, '编程＝通用模型');
    assert.deepEqual(roles.image, { providerId: w.id, model: 'seedream-3' }, '生图＝seedream');
    assert.deepEqual(roles.video, { providerId: w.id, model: 'seedance-1' }, '视频＝seedance');
    assert.deepEqual(roles.voice, { providerId: w.id, model: 'cosyvoice-v2' }, '语音＝cosyvoice');
    assert.deepEqual(roles.music, { providerId: w.id, model: 'suno-v3' }, '音乐＝suno');
    // resolveRole 走生效配置：能命中共享服务商并取到密钥（即"选完真能用"）
    const ri = models.resolveRole('r:role1', 'image');
    assert.ok(ri && ri.apiKey === 'KEY-ALL' && ri.model === 'seedream-3', '生图用途 resolveRole 命中共享服务商并取到密钥');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('共享自动选中·绝不覆盖被共享方已选：对话/编程保留对方原选，只补空着的生图/视频/语音/音乐', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-auto-keep-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // 被共享方 r:role1 自己已配一个对话模型，并手动选好了对话默认 + 编程用途
    const mine = models.upsertProvider('r:role1', { type: 'openai-compatible', name: '我的', baseURL: 'https://mine.example/v1', models: ['my-chat'], apiKey: 'KEY-MINE' });
    models.setDefault('r:role1', mine.id, 'my-chat');
    models.setRole('r:role1', 'coding', mine.id, 'my-chat');
    // wang 共享一个六类俱全的服务商
    const w = models.upsertProvider('wang', { type: 'openai-compatible', name: '全能', baseURL: 'https://all.example/v1', models: ['deepseek-chat', 'flux-pro', 'kling-v1', 'tts-1', 'music-x'], apiKey: 'KEY-ALL' });
    models.shareModels('wang', ['r:role1']);
    models.autoAssignSharedRoles(['r:role1']);
    const own = models.getOwnConfig('r:role1');
    assert.equal(own.defaultProvider, mine.id, '对话默认服务商保持对方原选（绝不被共享模型顶掉）');
    assert.equal(own.defaultModel, 'my-chat', '对话默认模型保持对方原选');
    const roles = models.getRoles('r:role1');
    assert.deepEqual(roles.coding, { providerId: mine.id, model: 'my-chat' }, '编程保持对方原选');
    // 空着的四类用途被共享模型补上
    assert.deepEqual(roles.image, { providerId: w.id, model: 'flux-pro' }, '生图（原空）补共享的 flux');
    assert.deepEqual(roles.video, { providerId: w.id, model: 'kling-v1' }, '视频（原空）补共享的 kling');
    assert.deepEqual(roles.voice, { providerId: w.id, model: 'tts-1' }, '语音（原空）补共享的 tts');
    assert.deepEqual(roles.music, { providerId: w.id, model: 'music-x' }, '音乐（原空）补共享的 music');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('共享自动选中·无可用模型则留空：只共享对话模型时，生图/视频/语音/音乐绝不硬塞', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-auto-empty-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    models.shareModels('wang', ['r:role1']);
    models.autoAssignSharedRoles(['r:role1']);
    const own = models.getOwnConfig('r:role1');
    assert.ok(own.defaultProvider && own.defaultModel === 'deepseek-chat', '对话能填（有通用模型）');
    const roles = models.getRoles('r:role1');
    assert.ok(roles.coding, '编程能填（通用模型）');
    assert.equal(roles.image, undefined, '生图无可用模型 → 留空（绝不硬塞对话模型当生图）');
    assert.equal(roles.video, undefined, '视频无可用模型 → 留空');
    assert.equal(roles.voice, undefined, '语音无可用模型 → 留空');
    assert.equal(roles.music, undefined, '音乐无可用模型 → 留空');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 首响加速⑧门禁（2026-08-24）：能力协商结果缓存（识图拒收线路每轮免白撞一次失败往返）——
test('首响加速⑧：识图拒收能力协商缓存（记账+发前预判剥离+按线路模型失效）', () => {
  const agent = readAgentSrc();
  assert.match(agent, /_IMG_REJECT_MEMO/, '必须有识图拒收协商缓存（能力协商结果缓存）');
  assert.match(agent, /_note_vision_reject\(provider\)/, '拒收发生处必须记账');
  const beforeSend = agent.slice(agent.indexOf('def run_agent('), agent.indexOf('for ev in _run_one('));
  assert.match(beforeSend, /if _messages_have_images\(user_messages\) and \(\s*_known_vision_reject\(provider\) or _vc_blind\(/,
    '仅带图片时查询拒收缓存，缓存命中时应跳过识图探测');
  assert.match(beforeSend, /img_stripped = True[\s\S]*?describe_images_for_textonly\(\s*list\(providers\[i:\]\), user_messages, force=True\)/,
    '已拒收的线路必须在首次调用前剥离图片，并允许备用模型转述');
});

/** skills/store.ts + 等价拆出的 match-core.ts 合并源码（2026-08-22：匹配纯函数内核已平移）。 */
// —— 视频创作台·请求负载解析族拆出 studio/parse.ts（2026-08-23）——
//   时间线片段/效果白名单/导出画布/字幕 cues/覆盖层/音频轨等前端送来的一切脏值，清洗成引擎能信的干净结构——
//   纯函数族（336 行）从 routes.ts 平移，routes 保留路由工厂与流式骨架并再导出（消费方 import 路径不变）。
//   钉死：①再导出完整（缺一个＝前端/引擎接线断链）；②解析族保持纯函数（不挂 express/不读写盘——脏值清洗与路由编排两层不回混）；
//   ③白名单语义不弱化（引擎烧不了的效果绝不放行透传假装）。
// —— 创作台媒体加工路由族拆出 studio/media-routes.ts（2026-08-23）——
//   transcode/gif/trim/subtitle-burn/auto-subtitle/frame/compress/storyboard/vertical 九个媒体加工端点
//   （收素材字节→spawn 引擎子命令真加工→落媒体库回同源 URL）从 routes.ts 平移，父工厂原位挂载（顺序不变）。
test('创作台媒体加工族拆出 media-routes.ts：原位挂载 + 九端点齐全（2026-08-23）', () => {
  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8');
  const mr = fs.readFileSync(new URL('../src/studio/media-routes.ts', import.meta.url), 'utf8');
  // ① 父工厂原位挂载（r.use 顺序不变——挂载必须在 return r 之前才生效）
  assert.match(routes, /import \{ createStudioMediaRouter \} from '\.\/media-routes\.js'/, 'routes 必须引入媒体族路由器');
  assert.match(routes, /r\.use\('\/', createStudioMediaRouter\(\{ media, modelStore \}\)\)/, '必须原位挂载（deps 注入不变）');
  assert.ok(routes.indexOf('createStudioMediaRouter({ media, modelStore })') < routes.indexOf('return r;'), '挂载必须在 return r 之前（路由生效）');
  // ② 九端点齐全（少一个＝那个一键功能 404）
  for (const ep of ['/transcode', '/gif', '/trim', '/subtitle-burn', '/auto-subtitle', '/frame', '/compress', '/storyboard', '/vertical']) {
    assert.ok(new RegExp("r\\.post\\('" + ep + "'").test(mr), `media-routes 必须有 ${ep} 端点`);
  }
  // ③ 族内保持「收字节→spawn→落库」同一骨架（receiveMultiFileBody/runEngineStudio 经 import 复用·不各拷一份）
  assert.match(mr, /import \{ receiveMultiFileBody \} from '\.\/routes\.js'/, '流式收字节骨架必须复用 routes（同一逻辑只留一处）');
  assert.match(mr, /import \{ runEngineStudio \} from '\.\.\/core\/engine-run\.js'/, '引擎子命令调用必须走 engine-run（同一入口）');
});

// —— 逐字稿专线「只认本轮新带音频」（用户 2026-07-03 真机坑）：上一轮传录音出了 Word，这一轮
//    「根据上面那份 Word 再做另一个文档」被误判成又要转写、把旧 Word 原样发回、没按新指令做。
//    病根＝旧口径 hasAudioFiles 扫的是整段历史（messages.some），旧附件残留在历史里就永远命中，且
//    正则 /(做).{0,8}(word|文档)/ 把「做一个品牌定位word文档」也算成转写意图。根治＝收口成只看**本轮**
//    （最后一条 user 消息）带没带音频。以下把"这一轮没新带音频就绝不走专线"钉成攻击样本（回退即红）。
test('逐字稿专线只认本轮新带音频：第二轮「基于上一份 Word 做另一文档」绝不再触发转写', () => {
  const audioFile = { name: '客户访谈.m4a', mime: 'audio/mp4', mediaUrl: 'https://x/a.m4a' };
  // 第一轮：真带音频 + 明确要转成文字 → 走专线（这是专线本该干的活，不能误伤）。
  assert.equal(
    wantsVerbatimTranscript([{ role: 'user', content: '把这段录音转成文字发我', files: [audioFile] }]),
    true,
    '本轮真带音频且要转写 → 必须走逐字稿专线（零回归）',
  );
  // 第一轮：带音频 + 「整理成 word 文档」这种口语 → 也走专线（本轮有音频，意图就是转写出文档）。
  assert.equal(
    wantsVerbatimTranscript([{ role: 'user', content: '把录音整理成一份word文档', files: [audioFile] }]),
    true,
    '本轮带音频 + 要出 word → 走专线（零回归）',
  );
  // ★ 用户那次真机坑：第二轮不再带任何新附件，只说「根据以上word文档做一个品牌定位word文档」。
  //   历史里仍残留第一轮的音频与它的 assistant 回复，但本轮没新带音频 → 绝不能再转写，必须交主模型据上文另做文档。
  const bugConversation = [
    { role: 'user', content: '把这段录音整理成word发我', files: [audioFile] },
    { role: 'assistant', content: '（这里是上一轮转写出来的录音文字记录 Word）' },
    { role: 'user', content: '根据以上word文档做一个品牌定位word文档发我' }, // 本轮无 files
  ];
  assert.equal(
    wantsVerbatimTranscript(bugConversation),
    false,
    '第二轮没新带音频（只基于上一份 Word 再做文档）→ 绝不能重新转写、把旧 Word 原样发回',
  );
  // 明确要「总结」时即便本轮真带音频也交主模型（既有守卫，一并守住不回退）。
  assert.equal(
    wantsVerbatimTranscript([{ role: 'user', content: '帮我总结一下这段录音的要点', files: [audioFile] }]),
    false,
    '本轮带音频但要「总结」→ 交主模型，不走逐字稿专线（零回归）',
  );
  // 压根没带过音频、只想做 word → 不走专线（避免纯文字请求被卷进转写分支）。
  assert.equal(
    wantsVerbatimTranscript([{ role: 'user', content: '帮我做一个品牌定位word文档' }]),
    false,
    '全程无音频 → 不走逐字稿专线',
  );
});

// —— 后端自产的逐字稿 Word 也要镜像进对话工作区（用户 2026-07-03 真机坑的另一半）：
//    #392 已让第二轮「据上一份 Word 再做」不再误触发转写；但那份逐字稿 Word 由后端 genDocxFromMarkdown
//    直接生成、不走引擎 run_tool，引擎的 _mirror_output_docs_to_workspace 镜像不到它 → 下一轮 AI 想
//    read_file 读它做品牌定位却找不到。mirrorBackendChatFileToWorkspace 补上这一镜像。以下钉成攻击样本。
test('后端自产逐字稿 Word 镜像进对话工作区：与下载卡片同名落盘、供下一轮按名读取', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-convmirror-'));
  try {
    const b64 = Buffer.from('这是录音转出来的文字内容', 'utf8').toString('base64');
    // 下载卡片名不带扩展名（handleLine 用 name=docTitle, ext='docx'）；镜像文件应是「同名.docx」，逐字一致（含全角括号）。
    const title = '客户访谈（录音文字记录）';
    const dest = mirrorBackendChatFileToWorkspace(root, title, 'docx', b64);
    assert.ok(dest, '分配了工作区(OWLAGENT_FS_ROOT) → 必须落盘');
    const expected = path.join(root, title + '.docx');
    assert.equal(dest, expected, '落盘名 = 下载卡片名 + .docx，逐字一致（全角括号原样保留）');
    assert.ok(fs.existsSync(expected), '镜像文件必须真的在对话工作区里，下一轮才 read 得到');
    assert.equal(fs.readFileSync(expected, 'utf8'), '这是录音转出来的文字内容', '内容与原 Word 字节一致');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 防回退·源码门禁：逐字稿 Word 生成后必须紧接着镜像进对话工作区（谁把这行删了，"据转写 Word 再做另一文档"又会找不到）。
test('防回退·源码门禁：transcribeAudiosToWord 生成 Word 后有 mirrorBackendChatFileToWorkspace 调用', () => {
  const jobsSrc = readChatJobsSrc(); // 2026-08-24 media-prep 合并读（媒体预处理族随迁）
  assert.match(
    jobsSrc,
    /genDocxFromMarkdown\(opts, docTitle, md\)[\s\S]{0,400}mirrorBackendChatFileToWorkspace\(opts\.childEnv\.OWLAGENT_FS_ROOT/,
    '逐字稿 Word 生成后必须紧接着镜像进对话工作区，供下一轮按名读取（用户 2026-07-03）',
  );
});

// —— 源码门禁：视频/图片分析(Qwen-VL)本地模型已彻底移除·识图统一走在线/Ollama 视觉模型（用户 2026-06-26）——
//   用户拍板：「把视频/图片分析(Qwen-VL)模型从 owlagent 里删掉，所有识图都暂时用云端模型，除非用户在模型配置页面用本地 Ollama 配置才用本地识图」。
//   本闸把「删干净 + 语音转写(SenseVoice)毫发无伤」钉成断言：谁日后又把本地 Qwen-VL 那套（38082 端口/analyzeImage/analyzeVideo/
//   hasNvidiaGpu/canVisionLocal/qwen_vl_server）接回来，跑一次 npm test 当场红；同时守住 ASR/SenseVoice 这条不能被误删。
//   （只读引擎 .py + 前后端源码比对·不碰运行中产品·零行为改——一处删全链：引擎 imagedesc/tools + 后端 local-multimodal/media-preprocess + 前端 api/media + ChatHome。）
test('源码门禁·Qwen-VL 本地识图已删净（识图统一走在线/Ollama）+ SenseVoice 语音转写完好无损·全链一致', () => {
  const imagedesc = fs.readFileSync(new URL('../../../engine/owlagent_engine/imagedesc.py', import.meta.url), 'utf8');
  const tools = readEngineToolsSrc();
  const localMM = fs.readFileSync(new URL('../src/media/local-multimodal.ts', import.meta.url), 'utf8');
  const mediaPre = fs.readFileSync(new URL('../src/media/media-preprocess.ts', import.meta.url), 'utf8');
  const apiMedia = fs.readFileSync(new URL('../../frontend/src/api/media.ts', import.meta.url), 'utf8');
  const chatHome = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8');
  assert.ok(
    imagedesc.length > 300 && tools.length > 5000 && localMM.length > 1000 && mediaPre.length > 2000 && apiMedia.length > 1000 && chatHome.length > 5000,
    '六份源码都应读到非空（读空说明路径错位、本闸形同虚设）',
  );

  // ① 引擎 imagedesc.py：纯文本兜底仍在；本地 VL 客户端符号一个不剩（回潮防线）。
  assert.ok(/def model_lacks_vision\(/.test(imagedesc), 'imagedesc 必须保留 model_lacks_vision（判主模型是否纯文本）');
  assert.ok(/def describe_images_for_textonly\(/.test(imagedesc), 'imagedesc 必须保留 describe_images_for_textonly（纯文本模型清图兜底）');
  for (const dead of ['_vl_up', '_describe', '_img_to_temp', 'local_vision_available', 'ocr_grounding_via_local', '_VL_URL', '38082']) {
    assert.ok(!imagedesc.includes(dead), `imagedesc 不得再残留已删的本地 VL 符号：${dead}`);
  }

  // ② 引擎 tools.py：_ocr_backend 只剩两层「chat / none」，绝不再返回 "local"，也不再调本地 VL grounding / 38082。
  assert.ok(/def _ocr_backend\(/.test(tools), 'tools 必须保留 _ocr_backend（扫描件 OCR 走哪条识图后端）');
  assert.ok(!/return ["']local["']/.test(tools), '_ocr_backend 绝不能再返回 "local"（本地 Qwen-VL 那层已删）');
  assert.ok(!/backend == ["']local["']/.test(tools), 'tools 不得再有 backend=="local" 的本地 VL 分支');
  assert.ok(!/ocr_grounding_via_local/.test(tools), 'tools 不得再调 imagedesc.ocr_grounding_via_local（已删）');
  assert.ok(!/38082/.test(tools), 'tools 不得再出现本地 VL 端口 38082');

  // ③ 后端 local-multimodal.ts：本地 Qwen-VL 客户端整套删净（VL_URL / 探活 / 分析 / GPU 探测 / 视觉能力字段 / 起服务 / off 开关）。
  for (const dead of ['VL_URL', 'vlAvailable', 'analyzeImage', 'analyzeVideo', 'hasNvidiaGpu', 'localVisionDisabled', 'canVisionLocal', 'vlUp', 'qwen_vl_server', 'Qwen2.5-VL', '38082', '本地识图.off', 'IMG_PROMPT', 'VIDEO_PROMPT']) {
    assert.ok(!localMM.includes(dead), `local-multimodal.ts 不得再残留已删的 Qwen-VL 符号：${dead}`);
  }
  // ★铁律：语音转写(SenseVoice/ASR) 必须毫发无伤——这条是用户明确要保留的。
  assert.ok(/ASR_URL/.test(localMM) && /38081/.test(localMM), 'local-multimodal.ts 必须保留 ASR 地址与 38081 端口（SenseVoice 语音转写）');
  assert.ok(/asr_gpu_server\.py/.test(localMM) && /sense-voice/.test(localMM), 'local-multimodal.ts 必须保留 SenseVoice 服务脚本与模型目录（语音转写不可被误删）');
  assert.ok(/export async function transcribe\(/.test(localMM) && /export function asrAvailable\(/.test(localMM), 'local-multimodal.ts 必须保留 transcribe / asrAvailable（语音转写对外能力）');
  assert.ok(/canTranscribe/.test(localMM), 'local-multimodal.ts 能力对象必须保留 canTranscribe（语音转写能力上报）');

  // ④ 后端 media-preprocess.ts：识图分支 + 串行闸（runExclusive）删净；语音转写主体（withRetry/分段转写）完好。
  for (const dead of ['analyzeImage', 'analyzeVideo', 'runExclusive', 'canVisionLocal', '.visual']) {
    assert.ok(!mediaPre.includes(dead), `media-preprocess.ts 不得再残留已删的视觉分支符号：${dead}`);
  }
  assert.ok(/withRetry/.test(mediaPre) && /transcribeAudioChunked/.test(mediaPre), 'media-preprocess.ts 必须保留 withRetry 与分段转写（语音转写主体不可删）');
  assert.ok(/canTranscribe/.test(mediaPre), 'media-preprocess.ts 必须仍按 canTranscribe 路由音频转写');

  // ⑤ 前端 api/media.ts：能力类型/初值删掉 gpu/vlUp/canVisionLocal；PreprocessResult 删掉 visual；canTranscribe 保留。
  for (const dead of ['canVisionLocal', 'vlUp', 'visual', 'gpu: boolean', 'gpu: false']) {
    assert.ok(!apiMedia.includes(dead), `api/media.ts 不得再残留已删的视觉字段：${dead}`);
  }
  assert.ok(/canTranscribe/.test(apiMedia) && /pipeline/.test(apiMedia), 'api/media.ts 必须保留 canTranscribe 与 pipeline（语音转写能力 + 流水线探测）');

  // ⑥ 前端 ChatHome.vue：mediaCaps 初值删掉 gpu/vlUp/canVisionLocal（pipeline 仍在，音视频入口不受影响）。
  for (const dead of ['vlUp: false', 'canVisionLocal: false', 'gpu: false']) {
    assert.ok(!chatHome.includes(dead), `ChatHome.vue mediaCaps 初值不得再残留：${dead}`);
  }
  assert.ok(/pipeline: false/.test(chatHome), 'ChatHome.vue 必须保留 mediaCaps 的 pipeline 初值（音视频入口探测不受影响）');
});

// —— 音频转文字「向麦克风看齐」：分段转写单段路由＝云端优先·本机兜底（用户 2026-07-08）——
//   用户：「音频转文字也向麦克风看齐——模型页选的是本地就走本地，选云端就用云端（短音频尤其合适），
//   超长的仍自动切段、云端不行照样兜回本机」。本闸**真跑** transcribeSegment（外部依赖靠参数注入·不必拉起
//   ffmpeg / 本地 SenseVoice 就能验路由），钉死六种情形：①配了云端且成→用云端·本机一次都不调 ②云端报错→落本机
//   ③云端抛异常→落本机 ④没配云端→直接本机·零回归 ⑤云端空串无 error＝这段没语音→照用空文本·不劳本机 ⑥两条都不成→跳过该段。
test('音频转文字·单段路由：云端优先·失败/未配自动兜回本机·真跑', async () => {
  const { transcribeSegment } = await import('../src/media/media-preprocess.js');

  // ① 配了云端且云端识别成功 → 用云端结果，本机（localTranscribe）一次都不该被调（短音频走云端·省本机 GPU）。
  {
    let localCalls = 0;
    const localTranscribe = async () => { localCalls++; return { ok: true, text: '本机结果' }; };
    const cloudAsr = async () => ({ text: '  云端结果  ' }); // 带首尾空格·验证会 trim
    const seg = await transcribeSegment('/seg_0.wav', cloudAsr, localTranscribe);
    assert.equal(seg.ok, true);
    assert.equal(seg.text, '云端结果'); // 已 trim
    assert.equal(localCalls, 0, '云端成功时绝不该再劳烦本机识别');
  }

  // ② 云端返回 error → 落本机兜底（云端没识别出/额度/网络问题都算这段没成·自动兜回免费本机）。
  //    ★2026-08-15：降级不再对用户静默——seg 带上 cloudFailed 原因，上层报一声「已自动改用本机识别」
  //    （用户真机：火山订阅过期、每段都静默落本机，全程蒙在鼓里）。
  {
    let localCalls = 0;
    const localTranscribe = async () => { localCalls++; return { ok: true, text: '本机兜底' }; };
    const cloudAsr = async () => ({ error: '云端额度不足' });
    const seg = await transcribeSegment('/seg_1.wav', cloudAsr, localTranscribe);
    assert.equal(seg.ok, true);
    assert.equal(seg.text, '本机兜底');
    assert.equal(localCalls, 1, '云端这段没成→必须落本机');
    assert.ok(seg.cloudFailed, '云端失败必须带原因（上层据此报给用户·别再静默降级）');
  }

  // ③ 云端**抛异常**（超时/连接抖动）→ 照样落本机、绝不让整条流水线崩。
  {
    let localCalls = 0;
    const localTranscribe = async () => { localCalls++; return { ok: true, text: '异常也兜住' }; };
    const cloudAsr = async () => { throw new Error('connect ETIMEDOUT'); };
    const seg = await transcribeSegment('/seg_2.wav', cloudAsr, localTranscribe);
    assert.equal(seg.ok, true);
    assert.equal(seg.text, '异常也兜住');
    assert.equal(localCalls, 1, '云端抛异常→必须落本机');
  }

  // ④ 没配云端（模型页选的是本地识别模型）→ 直接走本机·零回归（原本地-only 路径纹丝不动）。
  {
    let localCalls = 0;
    const localTranscribe = async () => { localCalls++; return { ok: true, text: '本地直转' }; };
    const seg = await transcribeSegment('/seg_3.wav', undefined, localTranscribe);
    assert.equal(seg.ok, true);
    assert.equal(seg.text, '本地直转');
    assert.equal(localCalls, 1, '没配云端→直接本机');
  }

  // ⑤ 云端返回空串且无 error（这段确无语音）→ 视为这段用云端·空文本，**不再**劳烦本机（避免空段又白跑一遍 GPU）。
  {
    let localCalls = 0;
    const localTranscribe = async () => { localCalls++; return { ok: true, text: '不该被调' }; };
    const cloudAsr = async () => ({ text: '   ' }); // 纯空白 → trim 成 ''
    const seg = await transcribeSegment('/seg_4.wav', cloudAsr, localTranscribe);
    assert.equal(seg.ok, true);
    assert.equal(seg.text, '', '云端空串＝这段没语音·照用空文本');
    assert.equal(localCalls, 0, '云端已明确这段没语音→不再劳烦本机');
  }

  // ⑥ 云端失败且本机也没成 → ok:false（这段跳过·长音频里单段失败绝不拖垮整体）。
  {
    const localTranscribe = async () => ({ ok: false });
    const cloudAsr = async () => ({ error: '云端也没成' });
    const seg = await transcribeSegment('/seg_5.wav', cloudAsr, localTranscribe);
    assert.equal(seg.ok, false, '两条路都没成→这段跳过（不拖垮整篇）');
  }

  // —— ★2026-08-15 云端识别降级可见性：失败原因翻人话 + 分段循环里报一声（静默降级＝用户蒙在鼓里，用户真机
  //    火山订阅过期、每段都无声落本机）。源门禁钉死，谁删了提示这条就红 ——
  {
    const mp = fs.readFileSync(new URL('../src/media/media-preprocess.ts', import.meta.url), 'utf8');
    assert.ok(mp.includes('cloudAsrFailBrief'), '必须有人话简述函数（订阅过期/限流/网络各说各的，别甩英文原文）');
    assert.ok(mp.includes('云端语音识别暂不可用'), '分段循环里必须 tick 报一声「已自动改用本机识别」（别静默降级）');
    assert.ok(mp.includes('cloudFailTold'), '每文件只报一次（别逐段刷屏）');
    const { cloudAsrFailBrief } = await import('../src/media/media-preprocess.js');
    assert.equal(
      cloudAsrFailBrief('code:45000000 InvalidSubscription message:Your account does not have a valid AgentPlan subscription'),
      '云端识别订阅已过期或未开通',
      '订阅过期要翻成中文人话',
    );
  }
});

// —— 音频转文字「向麦克风看齐」的**接线**门禁：云端识别模型从对话工作区解析·backend-only·绝不随对话 stdin 下发引擎 ——
//   守住整条接线不回潮：routes 起对话作业时把「当前工作区配置的云端语音识别模型」解析出来当 backend-only 兄弟字段传下去；
//   jobs 把它包成 CloudAsrFn（复用麦克风同一条 runEngineAsr）；且它**只在 opts 顶层**、绝不进 payload——下发引擎 stdin
//   的只有 opts.payload（见序列化），asrGen 一旦混进 payload 就等于把识别密钥塞进对话负载下发引擎，本闸当场红。
test('音频转文字·接线：asrGen 由 resolveAsrGen 解析·backend-only·绝不进 payload 下发引擎', () => {
  const routes = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const jobs = readChatJobsSrc(); // 2026-08-24 media-prep 合并读（媒体预处理族随迁）

  // routes：起对话作业时 asrGen: resolveAsrGen(...)（与麦克风 /api/chat/asr 同一口径解析当前工作区的云端识别模型）。
  assert.ok(routes.includes("asrGen: selectedMedia.connection('asr')"), '转写从本轮模型配置单独取出，不随聊天正文发送');

  // jobs：asrGen 是 ChatJobOpts 的 backend-only 字段；cloudAsrFor 复用 runEngineAsr（DRY·与麦克风同一条云端识别）。
  assert.ok(/asrGen\?:\s*unknown/.test(jobs), 'ChatJobOpts 必须有 backend-only 的 asrGen 字段');
  assert.ok(/function cloudAsrFor\(/.test(jobs), 'jobs 必须有 cloudAsrFor（把云端识别模型包成 CloudAsrFn）');
  assert.ok(/runEngineAsr\(\{\s*asrGen/.test(jobs), 'cloudAsrFor 必须复用 runEngineAsr（与麦克风同一条云端识别）');

  // ★铁律：下发引擎 stdin 的只有 opts.payload；asrGen 必须是 payload 的**兄弟**（在其之前声明），绝不能进 payload。
  const iAsr = jobs.indexOf('asrGen?: unknown');
  const iPayload = jobs.indexOf('payload: {');
  assert.ok(iAsr > 0 && iPayload > iAsr, 'asrGen 必须声明在 payload 之前（backend-only 兄弟字段·不在 payload 内）');
  // 常驻和一次性引擎实际收到的 stdin 由 unit/engine-handoff.test.ts 覆盖。
});

// —— 云端语音识别·瞬时错退避重试（2026-08-30 真机日志审计：163 次失败全是火山 ark「acquire failed」并发争抢/瞬时错，
//    集中在 3 个故障日；这类错隔 2s 多半已恢复——补一次重试把「本可云端转准」的段救回来，终态错（密钥无效）绝不白等重试）。
test('云端语音识别·瞬时错重试一次：acquire failed/超时/连接抖动→重试（2s 退避），密钥无效等终态错→立刻兜本机不白等', async () => {
  const mp = fs.readFileSync(new URL('../src/chat/media-prep.ts', import.meta.url), 'utf8');
  const { _cloudAsrTransient } = await import('../src/chat/media-prep.js');
  // ① 瞬时类（真机 163 次的实际形态全覆盖）→ 该重试
  assert.ok(_cloudAsrTransient('火山语音识别失败（code=45000051）：acquire failed err:call ark get status code:500 code:Internal'), 'acquire failed（并发争抢·真机主力形态）＝瞬时');
  assert.ok(_cloudAsrTransient('引擎调用超时（>30s）'), '超时＝瞬时');
  assert.ok(_cloudAsrTransient('fetch failed: read ECONNRESET'), '连接重置＝瞬时');
  // ② 终态类 → 绝不重试（白等）
  assert.ok(!_cloudAsrTransient('鉴权失败：Invalid API key'), '密钥无效＝终态（重试无意义）');
  assert.ok(!_cloudAsrTransient('音频格式不支持'), '格式错＝终态');
  // ③ 循环结构门禁：首次瞬时失败必须 continue 重试、且只重试一次（attempts 上限 2）
  assert.ok(/for \(let attempt = 0; attempt < 2; attempt\+\+\)/.test(mp), '重试循环最多两次（首次+1 次重试·绝不为故障日白等 N 次）');
  assert.ok(/_cloudAsrTransient\(lastErr\) && attempt === 0/.test(mp), '只有「瞬时错且还没重试过」才 continue 重试');
  assert.ok(/将落本机兜底/.test(mp), '重试耗尽/终态错照旧落本机兜底（用户 2026-07-08 口径不变）');
});

// —— 云端语音识别·终态优先（T173·用户 2026-09-05 真机：订阅过期，30 段音频白等 60 秒、白打 60 次引擎，最后还是全落本机）——
//   病根：火山的错误信封**恒为**「acquire failed err:call ark get status code:NNN code:XXX」，401/403 里也带着
//   「acquire failed」，于是被上面那条 CLOUD_ASR_TRANSIENT_RE 一网打尽判成瞬时错——每段退避 2s + 白打第二次。
//   修法：终态判定**先于**瞬时判定。铁律 0 红线同时钉死：408（请求超时）/429（限流）**绝不**算终态——
//   这两类退避后真能成，判成终态就把「本可云端转准」的段白送本机了（跟 2026-08-30 加重试的初衷正好相反）。
test('云端语音识别·终态优先：401/403/订阅过期不再被「acquire failed」信封骗成瞬时；408/429 照旧当瞬时重试', async () => {
  const { _cloudAsrTransient, _cloudAsrAccountFatal } = await import('../src/chat/media-prep.js');
  // ① 真机形态（信封里既有 acquire failed、又有 4xx）→ 必须判终态，别再白等一轮
  assert.ok(!_cloudAsrTransient('火山语音识别失败（code=45000051）：acquire failed err:call ark get status code:401 code:AuthenticationError'), '401 鉴权错＝终态（别被信封里的 acquire failed 骗了）');
  assert.ok(!_cloudAsrTransient('火山语音识别失败：acquire failed err:call ark get status code:403 InvalidSubscription'), '403 订阅未开通/过期＝终态');
  assert.ok(!_cloudAsrTransient('acquire failed err:call ark get status code:400 code:InvalidParameter'), '400 参数错＝终态（这一段重试也一样）');
  // ② 既有三条瞬时形态一条都不许被误伤（2026-08-30 真机 163 次失败的主力形态）
  assert.ok(_cloudAsrTransient('火山语音识别失败（code=45000051）：acquire failed err:call ark get status code:500 code:Internal'), '5xx 服务端瞬时错照旧＝瞬时');
  assert.ok(_cloudAsrTransient('引擎调用超时（>30s）'), '超时照旧＝瞬时');
  assert.ok(_cloudAsrTransient('fetch failed: read ECONNRESET'), '连接重置照旧＝瞬时');
  // ③ 铁律 0：408/429 是「慢下来再来」不是「你不行」——判成终态＝把本可云端转准的段白送本机
  assert.ok(_cloudAsrTransient('acquire failed err:call ark get status code:429 code:RateLimit'), '429 限流＝瞬时（退避后真能成，绝不判终态）');
  assert.ok(_cloudAsrTransient('acquire failed err:call ark get status code:408 code:RequestTimeout'), '408 请求超时＝瞬时（同上）');
  // ④ 账号级 / 参数级要分得开：只有账号级（密钥、订阅）配熔断整份文件，参数级只是「本段不重试」
  assert.ok(_cloudAsrAccountFatal('acquire failed err:call ark get status code:401 code:AuthenticationError'), '密钥错＝账号级（对每一段都成立）');
  assert.ok(_cloudAsrAccountFatal('code:45000000 InvalidSubscription message:no valid subscription'), '订阅过期＝账号级');
  assert.ok(!_cloudAsrAccountFatal('acquire failed err:call ark get status code:400 code:InvalidParameter'), '参数错只是这一段的事，绝不拿它熔断整份文件（后面的段照常打云端）');
  assert.ok(!_cloudAsrAccountFatal('引擎调用超时（>30s）'), '超时不是账号级');
  // ⑤ 源码闸：终态判定必须**排在**瞬时判定之前，顺序反了这条修法当场失效
  const mp = fs.readFileSync(new URL('../src/chat/media-prep.ts', import.meta.url), 'utf8');
  const iTerm = mp.indexOf('CLOUD_ASR_TERMINAL_RE.test(s)');
  const iTrans = mp.indexOf('CLOUD_ASR_TRANSIENT_RE.test(s)');
  assert.ok(iTerm > 0 && iTrans > iTerm, '_cloudAsrTransient 必须先判终态再判瞬时（顺序反了 401 又会被信封骗回去）');
  assert.ok(/4\(\?!08\|29\)/.test(mp), '终态正则必须把 408/429 排除在外（铁律 0：这两类退避后真能成）');
  // ⑥ 既有三段字面自保：上面那条已绿的「瞬时错重试一次」闸盯着它们，重构不许改掉
  assert.ok(/for \(let attempt = 0; attempt < 2; attempt\+\+\)/.test(mp), '重试循环两次上限的字面必须原样留着');
  assert.ok(/_cloudAsrTransient\(lastErr\) && attempt === 0/.test(mp), '「瞬时且没重试过才 continue」的字面必须原样留着');
  assert.ok(/将落本机兜底/.test(mp), '落本机兜底的字面必须原样留着');
});

// —— 云端语音识别·每文件熔断（T173）：这份文件确认是账号级终态（密钥错/订阅过期）后，后续段直接如实回原因、不再空打引擎。
//   本机兜底对每一段照跑，熔断只省掉**必然失败**的云端调用——一个字都不会少（铁律 0：不许拿熔断换掉转写结果）。
//   本闸真跑 cloudAsrFor 的闭包：故意给一个**不存在**的路径，读文件就在打引擎之前，所以
//   「返回的错误还是那句 ENOENT」＝真读了盘（也就真会去打引擎），「返回 terminal:true」＝在读盘前就短路了。
test('云端语音识别·每文件熔断：账号级终态后本文件后续段不再打引擎，换下一份文件重新给机会', async () => {
  const { cloudAsrFor } = await import('../src/chat/media-prep.js');
  // 路径里带 AuthenticationError：readFileSync 抛的 ENOENT 消息含这个词＝一条真实的账号级终态错，走的是生产同一条 catch→bail 路。
  const deadDir = path.join(os.tmpdir(), 'owl-asr-AuthenticationError-不存在-' + Date.now());
  const wav = path.join(deadDir, 'seg.wav');
  const scope: { dead?: string } = {};
  const asr = cloudAsrFor({ baseURL: 'https://example.invalid', model: 'x' }, undefined, scope);
  assert.ok(asr, '配了 asrGen 就该拿到云端识别回调');

  const t0 = Date.now();
  const first = await asr!(wav);
  assert.ok(String(first.error || '').includes('AuthenticationError'), '第 1 段：如实带出账号级终态原因');
  assert.equal(first.terminal, undefined, '第 1 段是真去试过的（没有短路标记）');
  assert.ok(scope.dead, '账号级终态必须记进这份文件的熔断记事本');

  const later: Array<{ error?: string; terminal?: boolean }> = [];
  for (let i = 1; i < 30; i++) later.push(await asr!(wav));
  assert.equal(later.filter((r) => r.terminal === true).length, 29, '后 29 段必须全部短路（terminal 只在「读盘前就返回」那条路上置位）');
  assert.ok(later.every((r) => r.error === first.error), '短路也要如实说清是哪个原因，不许含糊一句「识别失败」');
  // 30 段一次重试都不许发生：一次瞬时重试就是 2 秒，这里 30 段总耗时远低于一次重试
  assert.ok(Date.now() - t0 < 1500, `30 段熔断后应几乎零耗时（实测 ${Date.now() - t0}ms），绝不能还在逐段退避空等`);

  // 换下一份文件＝换一只新记事本：重新给云端机会（这中间说不定密钥已经换好了），绝不把熔断做成全局开关
  const scope2: { dead?: string } = {};
  const asr2 = cloudAsrFor({ baseURL: 'https://example.invalid', model: 'x' }, undefined, scope2);
  const fresh = await asr2!(wav);
  assert.equal(fresh.terminal, undefined, '换一份文件必须重新真去试一次（熔断只在同一份文件内生效）');

  // 源码闸：熔断记事本必须**按文件**建（建在文件循环里），别退回成一只被所有附件共用的
  const mp = fs.readFileSync(new URL('../src/chat/media-prep.ts', import.meta.url), 'utf8');
  assert.equal((mp.match(/cloudAsrFor\(opts\.asrGen, undefined, \{\}\)/g) || []).length, 2, '附件预处理与逐字稿专线各自每份文件建一只熔断记事本');
  assert.ok(/if \(scope\?\.dead\) return \{ error: scope\.dead, terminal: true \}/.test(mp), '熔断短路必须发生在读盘/打引擎之前');
  assert.ok(/_cloudAsrAccountFatal\(e\)\) scope\.dead = e/.test(mp), '只有账号级终态才配熔断（参数错绝不熔断整份文件）');
});

// —— 两路都败要说人话（T173）：云端坏了、本机也没起来时，上层原来只甩一句「各段都没转写成功」，
//   用户既不知道是订阅过期还是密钥错，也不知道本机识别根本没就绪——诊断信息不许在 transcribeSegment 这里断掉。
test('音频转文字·两路都败：把「云端为什么坏」一路带到最终报错里，别只说「各段都没转写成功」', async () => {
  const { transcribeSegment, cloudAsrFailBrief } = await import('../src/media/media-preprocess.js');
  const cloudErr = 'code:45000000 InvalidSubscription message:Your account does not have a valid AgentPlan subscription';
  const seg = await transcribeSegment('/x.wav', async () => ({ error: cloudErr }), async () => ({ ok: false }));
  assert.equal(seg.ok, false, '两路都没成照旧 ok:false（单段失败不拖垮整篇·零回归）');
  assert.ok(seg.cloudFailed && seg.cloudFailed.includes('InvalidSubscription'), '两路都败也要把云端坏在哪带出来');
  // 最终那句话真的说得清楚：含「云端」「不可用」与订阅这个真因
  const why = `云端识别不可用（${cloudAsrFailBrief(seg.cloudFailed || '')}）且本机识别未就绪`;
  assert.ok(why.includes('云端') && why.includes('不可用') && why.includes('订阅'), '最终报错要人话说清楚：云端不可用 + 具体原因');
  // 源码闸：汇总处必须真用上它（记的是**成没成都记**的最后一次云端失败原因）
  const mpre = fs.readFileSync(new URL('../src/media/media-preprocess.ts', import.meta.url), 'utf8');
  assert.ok(/let lastCloudFail = ''/.test(mpre), '分段循环要记住云端最后一次坏的原因');
  assert.ok(/if \(seg\.cloudFailed\) lastCloudFail = seg\.cloudFailed;/.test(mpre), '成没成都记（两路都败时这就是唯一的真原因）');
  assert.ok(/云端识别不可用（\$\{cloudAsrFailBrief\(lastCloudFail\)\}）且本机识别未就绪/.test(mpre), '汇总处必须复用既有的人话简述（别另写一份）');
});

// —— withRetry 对「不抛错、只是返回没成」的结果也重试（T173）：本机识别服务刚被 idle 杀掉、正在冷启的那几秒
//   返回的是 {ok:false} 而不是抛异常，以前直接当最终结果——这段字就白丢了。不传第 4 参的调用点行为逐字节不变。
test('音频转文字·withRetry：{ok:false} 也按同一退避重试；不传判定则一次即返（零回归）', async () => {
  const { withRetry } = await import('../src/media/media-preprocess.js');
  let calls = 0;
  const r = await withRetry('测试转写', async () => {
    calls++;
    return calls < 3 ? { ok: false, text: '' } : { ok: true, text: '第三次成了' };
  }, 3, (x) => !x.ok);
  assert.equal(r.ok, true, '前两次没成、第三次成→最终就该是成');
  assert.equal(r.text, '第三次成了');
  assert.equal(calls, 3, '前两次的 {ok:false} 必须真被重试（而不是当最终结果甩出去）');

  let calls2 = 0;
  const r2 = await withRetry('测试零回归', async () => { calls2++; return { ok: false }; });
  assert.equal(r2.ok, false);
  assert.equal(calls2, 1, '不传 isRetryable 的老调用点行为一字不变：{ok:false} 只调一次');

  const mpre = fs.readFileSync(new URL('../src/media/media-preprocess.ts', import.meta.url), 'utf8');
  assert.ok(/withRetry\('语音转写', \(\) => transcribe\(p, 5 \* 60_000\), 3, \(r\) => !r\.ok\)/.test(mpre), '语音转写这一路必须传上「没成就重试」的判定');
});

// —— 语音输入流式化（用户 2026-07-03「单次最长录 60 秒限制取消不要限制时长，流式输入」）——
//   ① 真跑切段大脑 MicSegmenter（前端 utils/micvad.ts·纯类零 DOM 依赖·tsx 直接执行）：
//      「说完一句的停顿」切段 / 连续说话 15s 硬切（单段有界=不限总时长的前提）/ 纯静音只重攒绝不白送识别 /
//      底噪自适应（风扇声不算说话·真人声照样认出）——改坏任何一条 = 丢字/永不出字/内存无界，当场红灯。
//   ② 源码门禁：ChatHome.vue 的 60 秒上限（MIC_MAX_MS/micAutoStop）必须删净；必须有 prewarm 预热、
//      分段发送、按序回填。读盘统一把 \r\n 归一成 \n 再断言（2026-07-03 autocrlf 血泪）。
test('语音输入流式化·VAD 切段真跑 + 60 秒上限删净（不限时长·边说边出字·内存有界）', async () => {
  const { MicSegmenter, frameRms } = await import('../../frontend/src/utils/micvad.js');
  const F = (4096 / 48000) * 1000; // ≈85.33ms：真实录音一帧（4096 采样 @48kHz）的毫秒数

  // frameRms 基本盘：静音=0，方波幅值 0.5 的 RMS=0.5
  assert.equal(frameRms(new Float32Array(8)), 0, '全零采样 RMS 必须为 0');
  assert.ok(Math.abs(frameRms(new Float32Array([0.5, -0.5, 0.5, -0.5])) - 0.5) < 1e-9, '±0.5 方波 RMS 必须为 0.5');

  // ① 说一句话（约 0.68s 有声）后停顿 ≥0.7s → 必须切段，且这段够格送识别
  {
    const v = new MicSegmenter();
    for (let i = 0; i < 4; i++) assert.equal(v.feed(0.001, F), null, '开头安静的校准帧不该切段');
    for (let i = 0; i < 8; i++) assert.equal(v.feed(0.08, F), null, '说话中途不该切段');
    let cut: string | null = null;
    let silent = 0;
    for (let i = 0; i < 12 && !cut; i++) {
      cut = v.feed(0.001, F);
      silent++;
    }
    assert.equal(cut, 'cut', '说完停顿≥0.7 秒必须切段（一句说完立刻送识别·边说边出字的命根）');
    assert.ok(silent * F >= 700 && silent * F <= 700 + F * 2, `切点必须落在 0.7s 停顿附近（实际 ${Math.round(silent * F)}ms）`);
    assert.ok(v.hasSpeech(), '这段有真人声，必须够格送识别');
    v.reset();
    assert.equal(v.speechMs, 0, 'reset 后必须是干净的新段');
  }

  // ② 连续说话从不停顿 → 必须在 15s 硬上限处切（单段内存有界；「不限总时长」靠的就是这刀）
  {
    const v = new MicSegmenter();
    v.feed(0.001, F);
    let cut: string | null = null;
    let ms = F;
    for (let i = 0; i < 400 && !cut; i++) {
      cut = v.feed(0.09, F);
      ms += F;
    }
    assert.equal(cut, 'cut', '连续说话必须在硬上限处切段（否则单段无限攒内存）');
    assert.ok(ms >= 15_000 && ms <= 15_000 + F * 2, `硬切必须发生在 15s 附近（实际 ${Math.round(ms)}ms）`);
    assert.ok(v.hasSpeech(), '硬切下来的是真人声，必须送识别');
  }

  // ③ 开着麦克风一直不说话 → 只会 idle-reset 丢静音重攒，绝不切出段来白送识别
  {
    const v = new MicSegmenter();
    let idleResets = 0;
    for (let i = 0; i < 300; i++) {
      const a = v.feed(0.0012, F);
      assert.notEqual(a, 'cut', '纯静音绝不能切出段来（否则空 WAV 白打识别接口）');
      if (a === 'idle-reset') {
        idleResets++;
        v.noteKept(F * 2); // 调用方留两帧尾巴防掐字头
      }
    }
    assert.ok(idleResets >= 1, '长静音必须触发 idle-reset（丢静音重攒·发呆不涨内存）');
    assert.ok(v.segMs < 12_000 + F, '静音段计时必须被 idle-reset 拉回（内存有界的账本）');
    assert.ok(!v.hasSpeech(), '纯静音段绝不够格送识别');
  }

  // ④ 底噪自适应：稳定环境噪声（风扇 0.02）不算说话；比噪声响一个量级的真人声（0.2）必须认出
  {
    const v = new MicSegmenter();
    for (let i = 0; i < 30; i++) v.feed(0.02, F);
    assert.equal(v.speechMs, 0, '稳定环境噪声绝不能被当成说话（阈值=底噪×3 抬上去了）');
    for (let i = 0; i < 6; i++) v.feed(0.2, F);
    assert.ok(v.speechMs >= F * 5, '真人声必须被认出来（底噪抬高后阈值仍分得清人声）');
  }

  // ⑤ 源码门禁：60 秒上限删净 + 流式管线三件套在位（CRLF 归一后断言；2026-08-24 语音输入族拆 micinput 后合并读）
  const home = readChatHomeSrc().replace(/\r\n/g, '\n');
  assert.ok(!home.includes('MIC_MAX_MS') && !home.includes('micAutoStop'), 'ChatHome 的 60 秒录音上限必须删净（用户明令不限时长）');
  assert.ok(home.includes('/api/chat/asr/prewarm'), '开录必须打 prewarm 预热（把本机识别的自动启动藏进说话时间）');
  assert.ok(home.includes('MicSegmenter') && home.includes('frameRms'), '录音必须走 utils/micvad 切段大脑（同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(home.includes('function cutSegment') && home.includes('function flushMicResults'), '必须有分段发送 + 按序回填（网络乱序时文字绝不串位）');
});

// —— 语音输入「边听边打字」（用户 2026-07-03「麦克风按钮语音流式输入，是边听边输入到对话框里面的」）——
//   ① 真跑软切：说满 3.5s 后逢"小换气"（~0.24s 微停顿）就先定稿一段——长句不必等 0.7s 大停顿，定稿更勤；
//      而段龄还小时微停顿绝不切（否则字间喘气就碎段）。
//   ② 源码门禁：滚动识别上屏管线在位——开口段抢先识别(tryPartial·节拍器·永远单飞)、统一拼装出口(composeMic)、
//      抢先文字(micHypo)被定稿替换、用户手改就地固化(micBaked·定稿不再追加防重复)、段被切走后迟到的抢先文字必须丢弃。
test('语音输入边听边打字·软切真跑 + 滚动识别上屏接线在位（说话过程中就出字·用户手改绝不被覆盖）', async () => {
  const { MicSegmenter } = await import('../../frontend/src/utils/micvad.js');
  const F = (4096 / 48000) * 1000; // ≈85.33ms 一帧

  // ① 段龄小（~1s）时 0.26s 微停顿绝不切段（防字间喘气碎段）
  {
    const v = new MicSegmenter();
    for (let i = 0; i < 3; i++) v.feed(0.001, F);
    for (let i = 0; i < 12; i++) assert.equal(v.feed(0.08, F), null, '说话中不切');
    for (let i = 0; i < 3; i++) assert.equal(v.feed(0.001, F), null, '段龄不足 3.5s 时微停顿绝不能切段（否则喘口气就碎段）');
  }

  // ② 说满 3.5s 后逢小换气（~0.26s）→ 必须软切（长句边说边定稿，不必等 0.7s 大停顿）
  {
    const v = new MicSegmenter();
    for (let i = 0; i < 3; i++) v.feed(0.001, F);
    let ms = 3 * F;
    while (ms < 4200) {
      assert.equal(v.feed(0.08, F), null, '连续说话中（无换气）不切');
      ms += F;
    }
    let cut: string | null = null;
    let silent = 0;
    for (let i = 0; i < 6 && !cut; i++) {
      cut = v.feed(0.001, F);
      silent++;
    }
    assert.equal(cut, 'cut', '说满 3.5s 后逢小换气必须软切（边听边打字的定稿节拍）');
    assert.ok(silent * F >= 240 && silent * F <= 240 + F * 2, `软切必须落在 0.24s 微停顿附近（实际 ${Math.round(silent * F)}ms）`);
    assert.ok(v.hasSpeech(), '软切下来的是真人声，必须送识别');
  }

  // ③ 源码门禁：滚动识别上屏管线在位（CRLF 归一后断言；2026-08-24 语音输入族拆 micinput 后合并读）
  const home = readChatHomeSrc().replace(/\r\n/g, '\n');
  assert.ok(home.includes('async function tryPartial') && home.includes('micPartialTimer'), '必须有抢先识别心跳（开口段先识别先上屏＝边听边打字的来源）');
  assert.ok(home.includes('micPartialInflight'), '抢先识别必须单飞（绝不并发轰炸本机识别）');
  assert.ok(home.includes('function composeMic'), '输入框写入必须收口到 composeMic 一处（草稿+定稿+抢先文字统一拼装）');
  assert.ok(home.includes('micSeq === segId'), '段被切走后迟到的抢先文字必须丢弃（只认还开着口的段，绝不错位）');
  assert.ok(home.includes('micBaked.has(seq)') && home.includes('micBaked.add(q)'), '用户手改输入框必须就地固化：固化段的定稿绝不再追加（防重复/防覆盖用户改动）');
  assert.ok((home.match(/micHypo\[seq\] = undefined/g) || []).length >= 1, '定稿到来必须替换该段抢先文字（屏上文字从假设升级为定稿）');
});

// —— 自动朗读 + 流式朗读（用户 2026-07-03「增加自动朗读开关…朗读变成流式输出，否则要等太久才朗读出来」）——
//   ① 真跑断句大脑 pullSentences（前端 utils/speakfeed.ts·纯函数零 DOM·tsx 直接执行）：
//      增量水位绝不重念/漏念；<think> 思考绝不念；``` 代码绝不念；半句扣到成句/final 才放；纯标点不值得念。
//      改坏任何一条 = 重复朗读/漏读/把思考和代码念出来，当场红灯。
//   ② 源码门禁：app store 有 autoSpeak 开关、「使用体验」页有自动朗读档、ChatHome 三处接线
//      （delta 喂句 / onDone 收尾 / onError 收火）、停止生成连朗读一起停、生成中有「停止朗读」钮、
//      老的「整篇合成完才开口」路径（speakViaServer）删净——同一逻辑只留一处。
test('自动朗读·流式断句真跑 + 开关与接线在位（边生成边念·思考代码绝不念·错误提示绝不念）', async () => {
  const { pullSentences } = await import('../../frontend/src/utils/speakfeed.js');

  // ① 增量水位：文本一段段长，凑满一句才吐、绝不重吐（自动朗读跟着流式 delta 断句的命根）
  {
    let text = '你好，这是第';
    let r = pullSentences(text, 0, false);
    assert.equal(r.sentences.length, 0, '半句不能吐（凑满一句才开口）');
    assert.equal(r.ptr, 0, '半句要扣在水位后面');
    text += '一句。这是第二';
    r = pullSentences(text, r.ptr, false);
    assert.deepStrictEqual(r.sentences, ['你好，这是第一句。'], '凑满的那句要原样吐出（含句末标点）');
    text += '句！还有半';
    const r2 = pullSentences(text, r.ptr, false);
    assert.deepStrictEqual(r2.sentences, ['这是第二句！'], '只吐新凑满的句，念过的绝不重吐');
    const r3 = pullSentences(text, r2.ptr, true); // 生成完了
    assert.deepStrictEqual(r3.sentences, ['还有半'], 'final 时结尾半句也要念（别吞尾巴）');
    assert.equal(r3.ptr, text.length, 'final 后水位走到底');
  }

  // ② <think> 思考绝不念：思考未闭合水位停在开标签口等；闭合后整段跳过、只念正文
  {
    let text = '<think>让我想想。这里有句号。';
    let r = pullSentences(text, 0, false);
    assert.equal(r.sentences.length, 0, '思考内容绝不能念出来（哪怕里面有句号）');
    assert.equal(r.ptr, 0, '思考未闭合：水位停在开标签口等');
    text += '想好了</think>答案是四十二。';
    r = pullSentences(text, r.ptr, false);
    assert.deepStrictEqual(r.sentences, ['答案是四十二。'], '思考闭合后只念正文');
    const r4 = pullSentences('先说结论。<think>没想完', 0, true);
    assert.deepStrictEqual(r4.sentences, ['先说结论。'], '到 final 也没闭合的思考整个丢掉（照 stripThink 的规矩）');
  }

  // ③ ``` 代码绝不念：围栏未闭合水位停在围栏口；闭合后整段跳过；围栏前的引子单独成句
  {
    let text = '代码如下：\n```python\nprint("hi")\n';
    let r = pullSentences(text, 0, false);
    assert.deepStrictEqual(r.sentences, ['代码如下：'], '围栏前的引子要念（它是正文）');
    assert.ok(text.slice(r.ptr).startsWith('```'), '围栏未闭合：水位停在围栏口等');
    text += '```\n运行即可。';
    r = pullSentences(text, r.ptr, false);
    assert.deepStrictEqual(r.sentences, ['运行即可。'], '代码整段绝不能念（听代码是折磨）');
    const rf = pullSentences('看这段：\n```js\nlet a=1;', 0, true);
    assert.deepStrictEqual(rf.sentences, ['看这段：'], '到 final 也没闭合的围栏整个丢掉');
  }

  // ③' ~~~ 波浪号围栏与 ``` 一视同仁：引擎 clean_for_speech 同时丢两种围栏，断句器也必须同样整段跳过——
  //     否则 ~~~ 里的代码会被逐行当正文念出来（听代码是折磨）。闭合围栏须同字符（~~~ 配 ~~~）。
  {
    let text = '示例如下：\n~~~python\nprint("secret code")\n';
    let r = pullSentences(text, 0, false);
    assert.deepStrictEqual(r.sentences, ['示例如下：'], '~~~ 围栏前的引子要念（它是正文）');
    assert.ok(text.slice(r.ptr).startsWith('~~~'), '~~~ 围栏未闭合：水位停在围栏口等');
    text += '~~~\n跑起来即可。';
    r = pullSentences(text, r.ptr, false);
    assert.deepStrictEqual(r.sentences, ['跑起来即可。'], '~~~ 里的代码整段绝不能念（与 ``` 一视同仁）');
    // 一整条闭合的 ~~~ 代码块：只念引子与收尾，代码一行都不念
    const whole = pullSentences('看这段：\n~~~js\nconst a = 1;\nconsole.log(a);\n~~~\n完成。', 0, true);
    assert.deepStrictEqual(whole.sentences, ['看这段：', '完成。'], '闭合 ~~~ 代码块：只念引子与收尾，代码一行不念');
    // ~~删除线~~（两个波浪号·行内强调）绝不能被当成围栏误吞：它是正文，要照念
    const strike = pullSentences('这是 ~~划掉的~~ 文字。', 0, true);
    assert.deepStrictEqual(strike.sentences, ['这是 ~~划掉的~~ 文字。'], '~~删除线~~（两个波浪号）不是围栏·正文照念不吞');
  }

  // ④ 纯标点/分隔线不值得念；连续标点收进同一句
  {
    const r = pullSentences('！\n---\n真的很棒！！？就这样。', 0, true);
    assert.deepStrictEqual(r.sentences, ['真的很棒！！？', '就这样。'], '纯标点/分隔线丢弃；连续标点并进一句');
    // setext 标题下划线 ====== 天然不值得念：\n 断句后自成一句、无字母数字→flush 过滤直接丢（与 --- 同理，无需专门处理）
    const s = pullSentences('重要结论\n======\n下面是正文。', 0, true);
    assert.deepStrictEqual(s.sentences, ['重要结论', '下面是正文。'], 'setext 下划线 ====== 自然丢弃（无实字→不念），标题与正文照念');
  }

  // ⑤ 源码门禁：开关 + 三处接线 + 停止联动 + 老整篇合成删净（CRLF 归一后断言）
  const appStore = fs.readFileSync(new URL('../../frontend/src/stores/app.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(appStore.includes("autoSpeak: 'owlagent.autoSpeak'") && appStore.includes('setAutoSpeak'), 'app store 必须有 autoSpeak 开关（持久化）');
  const settings = fs.readFileSync(new URL('../../frontend/src/components/SettingsPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(settings.includes('自动朗读') && settings.includes('setAutoSpeak(true)'), '「使用体验」页必须有自动朗读开关');
  const home2 = readChatHomeSrc().replace(/\r\n/g, '\n'); // 2026-08-24 朗读族拆 utils/speakrun.ts——合并读（接线在 ChatHome·状态机在 speakrun）
  assert.ok((home2.match(/autoSpeakOnDelta\(aiMsg/g) || []).length >= 2, '发送与重试的流式 delta 都必须接自动朗读');
  assert.ok((home2.match(/speakFeedDone\(aiMsg\)/g) || []).length >= 2, 'onDone 都必须收尾（结尾半句也念上）');
  assert.ok((home2.match(/speakFeedAbort\(aiMsg\)/g) || []).length >= 2, 'onError 都必须先收火（⚠️ 错误提示绝不被念出来）');
  assert.ok(home2.includes('run.feeding') && home2.includes('if (!run.feeding)'), 'onError 后必到的 onDone 绝不能再断新句（否则 ⚠️ 被念出来）');
  assert.ok(/from '\.(\.\/utils)?\/speakfeed'/.test(home2), '断句必须走 utils/speakfeed（同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(home2.includes('speakRun.convId === convId'), '「停止生成」必须连这条对话的自动朗读一起停（安静要真安静）');
  assert.ok(home2.includes('停止朗读（生成继续）'), '生成中必须有单独的「停止朗读」钮（正文按钮排生成完才出现）');
  assert.ok(!home2.includes('speakViaServer'), '老的「整篇合成完才开口」路径必须删净（流式朗读后同一逻辑只留一处）');
});

// —— 自动朗读「分角色 + 分用户」隔离（用户 2026-07-03「自动朗读开启和关闭按钮，没有分角色分用户隔离」）——
//   病根：autoSpeak 原先只用一个全局键 owlagent.autoSpeak，换用户/换角色都读同一个 → 全局串台。
//   根治：把开关按「登录用户 ＋ 当前角色」分区（utils/voicescope 纯函数），切用户/切角色都整页刷新重取作用域。
//   ① 真跑纯函数（tsx 直接执行）证隔离真值表；② 源码门禁证 app store 与 ChatHome 已按作用域接线。
test('自动朗读·分角色分用户隔离（作用域纯函数真跑 + store/接线在位）', async () => {
  const { makeVoiceScope, scopedKey, pickAutoSpeak } = await import('../../frontend/src/utils/voicescope.js');

  // ① 作用域键：用户名|角色id（角色空＝默认助手）；空用户名兜底 default，绝不产出会串台的空键
  assert.equal(makeVoiceScope('alice', 'r:1'), 'alice|r:1', '选中角色→用户名|角色id');
  assert.equal(makeVoiceScope('alice', ''), 'alice|default', '默认助手→用户名|default');
  assert.equal(makeVoiceScope('', ''), 'default|default', '未登录也要有稳定作用域（兜底 default）');
  assert.notEqual(makeVoiceScope('alice', ''), makeVoiceScope('bob', ''), '不同用户作用域必须不同（分用户）');
  assert.notEqual(makeVoiceScope('alice', 'r:1'), makeVoiceScope('alice', 'r:2'), '同用户不同角色作用域必须不同（分角色）');

  // ② 基础键接作用域后缀；空作用域退回基础键本身（向后兼容升级前的全局键）
  assert.equal(scopedKey('owlagent.autoSpeak', 'alice|r:1'), 'owlagent.autoSpeak::alice|r:1', '有作用域→键带后缀分区');
  assert.equal(scopedKey('owlagent.autoSpeak', ''), 'owlagent.autoSpeak', '空作用域→退回全局键（老数据仍读得到）');

  // ③ 隔离真值表：本作用域存过一律以自己为准；没存过→默认助手迁移历史全局值、其余角色出厂关闭
  assert.equal(pickAutoSpeak('1', null, ''), true, '默认助手：本作用域存过开→开');
  assert.equal(pickAutoSpeak('0', '1', ''), false, '本作用域存过关→关（哪怕历史全局是开，也以自己为准＝真隔离）');
  assert.equal(pickAutoSpeak('1', '0', 'r:1'), true, '某角色：本作用域存过开→开');
  assert.equal(pickAutoSpeak(null, '1', ''), true, '默认助手没存过→首次沿用历史全局值迁移（老用户习惯不丢）');
  assert.equal(pickAutoSpeak(null, '1', 'r:1'), false, '别的角色没存过→绝不继承全局，出厂默认关闭（新角色不莫名其妙自动朗读）');
  assert.equal(pickAutoSpeak(null, null, ''), false, '谁都没存过→出厂默认关闭');

  // ④ 源码门禁：app store 有作用域态 + setAutoSpeak 按作用域写盘 + applyVoiceScope 注入；ChatHome 两处接线
  const appStore = fs.readFileSync(new URL('../../frontend/src/stores/app.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(appStore.includes('voiceScope:') && appStore.includes('applyVoiceScope('), 'app store 必须有语音作用域态与注入动作');
  assert.ok(appStore.includes('scopedKey(LS.autoSpeak, this.voiceScope)'), 'setAutoSpeak/重载必须按作用域读写（不能再用裸的全局键，否则又串台）');
  assert.ok(appStore.includes("from '../utils/voicescope'"), '作用域逻辑必须走 utils/voicescope（纯函数·门禁真跑的就是它·同一逻辑只留一处）');
  const home = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok((home.match(/app\.applyVoiceScope\(/g) || []).length >= 2, 'ChatHome 必须两处注入作用域：onMounted 先按默认助手就位 + loadActiveRole 细化到当前角色');
  assert.ok(home.includes("app.applyVoiceScope(auth.user?.username || '', activeRoleId.value)"), '拿到当前角色后必须按(用户+角色)细化作用域');
});

// —— 朗读批间间隔 ≤3 秒（用户 2026-07-03「每次输出和下一次输出间隔不要超过3秒」＋
//    「当用户切换用语音合成大模型的时候，也……段与段间隔封在 3 秒内」）——
//   批间静音 ≈ 合成下一批的耗时（合成 ≈ 批字数 × 每字毫秒）。批大小改成自适应：
//   batchCharCap = 3 秒预算 ÷ 实测每字合成毫秒（夹 16~240）→ 合成一批最多约 3 秒 → 批间间隔封在 3 秒内。
//   速度账 emaUpdate **按场立新账 + 变慢立即采纳**：换了语音合成大模型（后端逐请求取当前配置的模型），
//   新一场首批单句实测出新模型真速度、第二批起按新账封批——绝不拿旧模型的快账攒出超时大批。
//   ① 真跑 batchCharCap：快引擎封顶 240 保韵律、慢引擎按预算缩批、极慢保底 16 字、无样本回保守默认、非法不炸；
//   ② 真跑 emaUpdate：首样本直接立账、变慢立即采纳（3 秒承诺优先）、变快温和跟进（α=0.4）、非法样本不记账；
//   ③ 源码门禁：takeBatch 用本场账 run.msPerChar、synthOne 真计时记账、全局跨场旧账删净——谁改坏当场红灯。
test('朗读批间隔≤3秒·自适应批大小+速度账真跑 + 接线在位（切换语音合成大模型也守3秒·慢引擎小批勤出声）', async () => {
  const { batchCharCap, emaUpdate } = await import('../../frontend/src/utils/speakfeed.js');

  // ① batchCharCap 边界真跑：预算 3000ms
  assert.equal(batchCharCap(5), 240, '快引擎（5ms/字→600 字预算）必须封顶 240（韵律连贯，间隔本就远小于 3 秒）');
  assert.equal(batchCharCap(100), 30, '慢引擎 100ms/字 → 3000/100=30 字（合成这批 ≈3 秒，间隔不超）');
  assert.equal(batchCharCap(500), 16, '极慢 500ms/字 → 6 字要保底到 16（别把句子切到没法念；此时诚实接近 3 秒×字数下限）');
  assert.equal(batchCharCap(null), 72, '没实测样本 → 保守 72 字起步（第一批实测后立即自适应）');
  assert.equal(batchCharCap(0), 72, '非法 0 → 回保守默认（绝不除零）');
  assert.equal(batchCharCap(-3), 72, '非法负数 → 回保守默认');
  assert.equal(batchCharCap(Number.NaN), 72, '非法 NaN → 回保守默认（绝不 NaN 传染）');
  assert.equal(batchCharCap(50, 1000), 20, '预算可配：1000ms ÷ 50ms/字 = 20 字');

  // ② emaUpdate 真跑：切换模型的命根——变慢必须立即采纳，绝不按乐观旧账攒大批
  assert.equal(emaUpdate(null, 50), 50, '首样本直接立账（新一场首批实测出当前模型真速度）');
  assert.equal(emaUpdate(10, 100), 100, '样本更慢 → 立即采纳（切到慢模型/负载升高，下一批马上按真慢速封小批）');
  assert.equal(emaUpdate(100, 10), 100 * 0.6 + 10 * 0.4, '样本更快 → 温和跟进 α=0.4（批大只关乎韵律，防单次抖动）');
  assert.equal(emaUpdate(80, 0), 80, '非法样本 0 → 不记账，原账保留');
  assert.equal(emaUpdate(80, Number.NaN), 80, '非法样本 NaN → 不记账');
  assert.equal(emaUpdate(null, -5), null, '非法样本且无旧账 → 仍无账（batchCharCap 会走保守默认）');

  // ③ 源码门禁：本场账接线 + 全局跨场旧账删净（CRLF 归一后断言；2026-08-24 朗读族拆 speakrun 后合并读）
  const home = readChatHomeSrc().replace(/\r\n/g, '\n');
  assert.ok(home.includes('batchCharCap(run.msPerChar)'), 'takeBatch 必须用**本场**速度账封批（绝不改回固定 240）');
  assert.ok(home.includes('run.msPerChar = emaUpdate(run.msPerChar'), 'synthOne 必须经 emaUpdate 记本场账（同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(home.includes('performance.now() - t0'), '速度账必须来自真计时（performance.now 前后差），不许拍脑袋');
  assert.ok(home.includes('msPerChar: null,'), '每场朗读开局必须立空账（首批单句实测当前模型真速度——切换模型也守 3 秒的根）');
  assert.ok(!home.includes('synthMsPerChar'), '全局跨场速度账必须删净（跨场留旧账＝切换模型后拿旧模型快账攒大批的病根）');
});

// —— 朗读绝不逐字念一长串网址（#420·用户重度用自动朗读）——
//   服务器语音合成走引擎 tts.clean_for_speech（权威清洗，已治网址）；但**浏览器嗓音**这条退路
//   （没配语音合成大模型时的出厂默认）是 mdToPlainText → SpeechSynthesisUtterance 直接念、不经引擎，
//   而 mdToPlainText 底层 markdown-it 开了 linkify、把裸网址原文留进纯文本 → 会被逐字念成「h-t-t-p-s-冒号…」。
//   故朗读入队处补 stripUrlsForSpeech（前端 utils/speakfeed.ts·纯函数·与引擎 clean_for_speech 同一套规则），
//   把裸网址念成「链接」二字。
//   ① 真跑纯函数：裸 http(s)/www 网址 → 「链接」、网址后正文与句末标点原样留住、绝不误伤 3.14/v2.0/index.js；
//   ② 源码门禁：三个朗读入队处（首句/流式跟读/收尾半句）都必须经 stripUrlsForSpeech（改一处先摸全链），
//      而复制/显示那条绝不能沾（要留可点真网址）。改坏任一条＝当场红灯。
test('朗读绝不逐字念网址：裸链接念成「链接」·正文留住·不误伤带点普通词（#420）', async () => {
  const { stripUrlsForSpeech } = await import('../../frontend/src/utils/speakfeed.js');

  // ① 裸 http 网址 → 「链接」，前后正文与句末标点原样留住
  const a = stripUrlsForSpeech('详见 https://platform.minimaxi.com/a/b?x=1 完成实名认证。');
  assert.ok(!a.includes('http') && !a.includes('minimaxi'), '裸网址不能原样留下逐字念');
  assert.ok(a.includes('链接'), '裸网址念成「链接」二字');
  assert.ok(a.includes('详见') && a.includes('完成实名认证。'), '网址前后的正文与句末标点原样留住');

  // ② www. 起头也算网址
  const b = stripUrlsForSpeech('访问 www.example.com 注册即可。');
  assert.ok(!b.includes('www') && !b.includes('example.com'), 'www 网址不能原样留下');
  assert.ok(b.includes('链接') && b.includes('注册即可。'), 'www 网址念成「链接」·正文留住');

  // ③ 绝不误伤带点普通词（没有 http(s)/www 起头，不是网址）
  const c = stripUrlsForSpeech('圆周率约 3.14，版本 v2.0，入口 index.js 文件。');
  assert.ok(c.includes('3.14') && c.includes('v2.0') && c.includes('index.js'), '3.14/v2.0/index.js 绝不当网址念成「链接」');
  assert.ok(!c.includes('链接'), '带点普通词不该冒出「链接」');

  // ③' 中文常把网址直接贴着后文写、不留空格：绝不能把网址后紧贴的中文一起吞掉（网址只含 ASCII，遇汉字天然收口）
  const d = stripUrlsForSpeech('访问https://example.com完成注册。');
  assert.ok(d.includes('链接') && !d.includes('example.com'), '紧贴中文的裸网址也要念成「链接」');
  assert.ok(d.includes('完成注册。'), '紧贴网址后的中文与句末标点绝不能被吞（把正文念丢比念网址更糟）');

  // ④ 源码门禁：三个朗读入队处（首句/流式跟读/收尾半句）都经统一净化 toSpeechText，复制/显示那条不沾（留可点真网址与真编号）
  //   （2026-08-24 朗读族拆 utils/speakrun.ts——toSpeechText 与三处入队在 speakrun、mdToPlainText 与复制在 ChatHome，合并读）
  const home2 = readChatHomeSrc().replace(/\r\n/g, '\n');
  const speakWraps = home2.match(/\.map\(toSpeechText\)/g) || [];
  assert.equal(speakWraps.length, 3, '三个朗读入队处（首句/流式跟读/收尾半句）都必须经 toSpeechText 统一净化（漏一个那条路就逐字念网址/把「1.」念成「一点」）');
  // toSpeechText 只此一处定义，串上两把刀：净裸网址(stripUrlsForSpeech) + 剥行首列表号(stripListMarkerForSpeech)，最后 trim
  assert.ok(
    /function toSpeechText\([^)]*\)[^{]*\{\s*return stripListMarkerForSpeech\(stripUrlsForSpeech\(mdToPlainText\(s\)\)\)\.trim\(\)/.test(home2),
    'toSpeechText 必须串上 stripUrlsForSpeech(净网址)+stripListMarkerForSpeech(剥列表号)（同一逻辑只留一处）',
  );
  assert.ok(
    /import \{[^}]*\bstripUrlsForSpeech\b[^}]*\} from '\.(\.\/utils)?\/speakfeed'/.test(home2),
    '朗读净网址走 utils/speakfeed（同一逻辑只留一处·门禁真跑的就是它）',
  );
  assert.ok(
    /import \{[^}]*\bstripListMarkerForSpeech\b[^}]*\} from '\.(\.\/utils)?\/speakfeed'/.test(home2),
    '朗读剥列表号走 utils/speakfeed（与引擎 clean_for_speech ⑤ 同一套规则）',
  );
  assert.ok(home2.includes('mdToPlainText(m.content)'), '复制整条仍走 mdToPlainText 原样（复制/显示要留可点真网址与真编号）');
  assert.ok(
    !/stripUrlsForSpeech\(mdToPlainText\(m\.content\)\)/.test(home2),
    '复制/显示那条绝不能套 stripUrlsForSpeech（那是朗读专用·会把可点真网址毁成「链接」）',
  );
});

// —— 朗读绝不把行首「1.内容」念成「一点内容」：剥有序列表号 stripListMarkerForSpeech（#424）——
//   中文常写「1.第一步」不留空格，markdown-it 因缺空格不当它是列表、原样留下，嗓音就把行首「1.」念成「一点」。
//   故朗读入口补这一刀（与引擎 tts.clean_for_speech ⑤ 同一套规则）：行首序号后空格可有可无一律剥；
//   (?!\d) 安全命门只剥「点/顿号后不是数字」的真列表号，绝不误伤小数/版本号（3.14、2.0 必须原样留）。
//   只动朗读文本，绝不碰界面显示/复制（那两条要留真列表编号）——源码门禁在上一条 #420 的 ④ 里一并钉死。
test('朗读剥行首有序列表号：「1.内容」不念成「一点内容」·绝不误伤小数版本号（#424）', async () => {
  const { stripListMarkerForSpeech } = await import('../../frontend/src/utils/speakfeed.js');

  // ① 无空格的中文序号（最常见）：点/右括号/顿号起头都剥掉，正文原样留
  assert.equal(stripListMarkerForSpeech('1.第一步'), '第一步', '「1.第一步」剥成「第一步」（绝不念成「一点第一步」）');
  assert.equal(stripListMarkerForSpeech('2、第二步'), '第二步', '顿号序号「2、第二步」也剥');
  assert.equal(stripListMarkerForSpeech('3)第三步'), '第三步', '右括号序号「3)第三步」也剥');
  // ② 带空格的标准序号照剥（与引擎一致）
  assert.equal(stripListMarkerForSpeech('1. 有空格也照剥'), '有空格也照剥', '带空格的「1. 」也剥');

  // ③ 安全命门：点/顿号后是数字的小数、版本号绝不能被误当序号剥掉（(?!\d) 守着）
  assert.equal(stripListMarkerForSpeech('3.14 是圆周率'), '3.14 是圆周率', '小数 3.14 绝不能被当序号剥');
  assert.equal(stripListMarkerForSpeech('2.0 版本已发布'), '2.0 版本已发布', '版本号 2.0 绝不能被当序号剥');

  // ④ 逐行剥（gm 模式）且绝不跨行吃字：多行各剥各的行首序号，换行与后续正文一字不丢
  assert.equal(stripListMarkerForSpeech('1.第一\n2.第二\n3.第三'), '第一\n第二\n第三', '多行逐行剥、换行保留、绝不跨行吞字');
  // ⑤ 非行首的数字点绝不动（只吃行首）
  assert.equal(stripListMarkerForSpeech('见第1.条说明'), '见第1.条说明', '行中间的「1.」不是列表号，绝不剥');
});

// —— 语音偏好「分用户＋分角色」作用域：自动朗读开关按(登录用户+当前角色)各记各的，改一个绝不串到另一个（用户 2026-07-03）——
//   历史坑：先前自动朗读用一个**全局键**，换用户/换角色全串台（A 开了 B 也跟着开）。改成给键接「用户名|角色id」作用域后缀隔离。
//   pickAutoSpeak 扛着两条最易回归的铁律：①本作用域单独设过就一律以自己为准(legacy 全局绝不越权覆盖)；
//   ②从没设过时——只有「默认助手(roleId 空)」首次沿用历史全局值做迁移(老习惯不丢)，其余角色一律出厂默认关(新角色绝不因全局开着就自动念)。
//   ②正是防串台的命门：一旦漏了「roleId 非空→关」这道闸，非默认角色就会去读全局、又串回老 bug。改坏＝当场红灯。
test('语音偏好分用户分角色作用域：自动朗读绝不串台 + 仅默认助手迁移历史全局（#427）', async () => {
  const { makeVoiceScope, scopedKey, pickAutoSpeak } = await import('../../frontend/src/utils/voicescope.js');

  // —— makeVoiceScope：用户名|角色id，空值各退 'default'、首尾去空 ——
  assert.equal(makeVoiceScope('alice', 'sales'), 'alice|sales', '用户+角色拼作用域');
  assert.equal(makeVoiceScope('', ''), 'default|default', '空用户/空角色各退 default');
  assert.equal(makeVoiceScope('  bob  ', '  r1  '), 'bob|r1', '首尾空白要去掉');
  assert.equal(makeVoiceScope('alice', ''), 'alice|default', '角色空＝默认助手');
  // 不同(用户,角色)必得不同作用域——这是"各记各的"的地基
  assert.notEqual(makeVoiceScope('a', 'x'), makeVoiceScope('a', 'y'), '同用户不同角色：作用域不同');
  assert.notEqual(makeVoiceScope('a', 'x'), makeVoiceScope('b', 'x'), '不同用户同角色：作用域不同');

  // —— scopedKey：基础键接作用域后缀；作用域空时退回裸键（向后兼容升级前的全局键）——
  assert.equal(scopedKey('autoSpeak', 'alice|sales'), 'autoSpeak::alice|sales', '接作用域后缀');
  assert.equal(scopedKey('autoSpeak', ''), 'autoSpeak', '作用域空＝退回裸基础键（兼容老全局键）');
  assert.notEqual(scopedKey('k', 'a'), scopedKey('k', 'b'), '不同作用域得不同键（localStorage 各存各的，不碰撞）');

  // —— pickAutoSpeak：隔离 + 迁移的核心逻辑 ——
  // ① 本作用域单独设过 → 一律以自己为准，legacy 全局绝不越权
  assert.equal(pickAutoSpeak('1', '0', 'sales'), true, '① 本作用域存 1 → 开（不看 legacy）');
  assert.equal(pickAutoSpeak('0', '1', ''), false, '① 本作用域存 0 → 关，即便历史全局是 1 也绝不被它覆盖（真隔离）');
  // ② 从没设过 + 默认助手(roleId 空) → 首次沿用历史全局值做迁移（老用户习惯不丢）
  assert.equal(pickAutoSpeak(null, '1', ''), true, '② 默认助手首次：沿用历史全局 1 → 开（迁移不丢老习惯）');
  assert.equal(pickAutoSpeak(null, '0', ''), false, '② 默认助手首次：历史全局 0 → 关');
  assert.equal(pickAutoSpeak(null, null, ''), false, '② 默认助手首次且无历史 → 出厂默认关');
  // ③ ★防串台命门：从没设过 + 非默认角色 → 一律关，绝不去读全局（否则串回老 bug）
  assert.equal(pickAutoSpeak(null, '1', 'sales'), false, '③ ★非默认角色首次：全局开着也绝不自动开（防串台命门）');
  assert.equal(pickAutoSpeak(null, null, 'sales'), false, '③ 非默认角色首次且无历史 → 关');

  // —— 端到端串台防线：用 makeVoiceScope+scopedKey+pickAutoSpeak 串起来，模拟两用户/两角色各读各的 localStorage 键 ——
  const store = new Map<string, string>();
  const LS_AUTO = 'owl.autoSpeak';
  const get = (k: string): string | null => (store.has(k) ? (store.get(k) as string) : null); // 缺失＝null，与 localStorage.getItem 契约一致
  // alice 默认助手开了自动朗读（只写自己作用域的键，绝不回写全局）
  const scAlice = makeVoiceScope('alice', '');
  store.set(scopedKey(LS_AUTO, scAlice), '1');
  // bob 默认助手从没设过、历史全局也没有 → 绝不因 alice 开着就被打开
  const scBob = makeVoiceScope('bob', '');
  assert.notEqual(scAlice, scBob, '不同用户作用域不同');
  assert.equal(pickAutoSpeak(get(scopedKey(LS_AUTO, scBob)), get(LS_AUTO), ''), false, '★串台防线：alice 开了自动朗读，bob 绝不跟着被打开');
  // alice 换到"销售"角色（没单独设过、全局也没有）→ 新角色默认关，默认助手开着≠新角色自动念
  const scAliceSales = makeVoiceScope('alice', 'sales');
  assert.equal(pickAutoSpeak(get(scopedKey(LS_AUTO, scAliceSales)), get(LS_AUTO), 'sales'), false, '★串台防线：同用户换新角色也各记各的，默认助手开着≠新角色自动开');

  // —— 源码门禁：app.ts 写盘只写**作用域键**、绝不回写裸全局键（否则串台复发）；重载走 pickAutoSpeak(作用域值, 历史全局, 角色) ——
  const app = fs.readFileSync(new URL('../../frontend/src/stores/app.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import \{[^}]*\bpickAutoSpeak\b[^}]*\} from '\.\.\/utils\/voicescope'/.test(app), 'app.ts 必须用 utils/voicescope 纯函数（同一逻辑只留一处）');
  assert.ok(app.includes('setItem(scopedKey(LS.autoSpeak, this.voiceScope)'), '自动朗读写盘必须写**作用域键**（绝不回写裸全局键，否则换用户/角色串台复发）');
  assert.ok(app.includes('pickAutoSpeak('), '重载自动朗读初值必须走 pickAutoSpeak（隔离+迁移同一套口径）');
});

// —— 语音偏好「仅分用户」作用域：麦克风语音输入按登录用户各记各的，不同用户绝不共用一个开关（用户 2026-07-06 #474）——
//   历史坑：voiceInput 原先只用一个**全局键** owlagent.voiceInput，同一浏览器换用户读的都是它 → 不同用户共用一个开关
//   （用户测云端版换账号发现「使用体验页面，语音输入按钮，没有做到用户隔离，不同用户用的是一个开关」）。根治：给键接**仅用户名**作用域后缀隔离。
//   为什么按用户而非用户+角色（跟自动朗读不同）：开不开麦克风是「这个人的输入习惯」、跨他所有角色一致；自动朗读才是按角色各异的。
//   pickVoiceInput 扛两条最易回归的铁律：①本用户单独设过就一律以自己为准(legacy 全局绝不越权覆盖)；②没设过才首次沿用历史全局迁移(老习惯不丢)。
test('语音输入·仅分用户作用域：不同用户绝不共用一个开关 + 首次沿用历史全局迁移（#474）', async () => {
  const { makeUserScope, scopedKey, pickVoiceInput } = await import('../../frontend/src/utils/voicescope.js');

  // —— makeUserScope：只按用户名分区（与角色无关）；空用户名兜底 default、首尾去空 ——
  assert.equal(makeUserScope('alice'), 'alice', '用户名即作用域（不掺角色）');
  assert.equal(makeUserScope(''), 'default', '空用户名兜底 default（绝不产出会串台的空作用域）');
  assert.equal(makeUserScope('  bob  '), 'bob', '首尾空白要去掉');
  assert.notEqual(makeUserScope('alice'), makeUserScope('bob'), '不同用户作用域必须不同（分用户隔离的地基）');

  // —— scopedKey：基础键接用户后缀；作用域空退回裸键（向后兼容升级前的全局键）——
  assert.equal(scopedKey('owlagent.voiceInput', 'alice'), 'owlagent.voiceInput::alice', '有作用域→键带用户后缀分区');
  assert.equal(scopedKey('owlagent.voiceInput', ''), 'owlagent.voiceInput', '空作用域→退回全局键（老数据仍读得到）');

  // —— pickVoiceInput：隔离 + 迁移的核心逻辑 ——
  // ① 本用户单独设过 → 一律以自己为准，legacy 全局绝不越权
  assert.equal(pickVoiceInput('1', '0'), true, '① 本用户存 1 → 开（不看 legacy）');
  assert.equal(pickVoiceInput('0', '1'), false, '① 本用户存 0 → 关，即便历史全局是 1 也绝不被它覆盖（真隔离）');
  // ② 从没设过 → 首次沿用历史全局值迁移（升级前老习惯不丢）
  assert.equal(pickVoiceInput(null, '1'), true, '② 没设过：沿用历史全局 1 → 开（迁移不丢老习惯）');
  assert.equal(pickVoiceInput(null, '0'), false, '② 没设过：历史全局 0 → 关');
  assert.equal(pickVoiceInput(null, null), false, '② 没设过且无历史 → 出厂默认关');

  // —— 端到端串台防线：串起 makeUserScope+scopedKey+pickVoiceInput，模拟同一浏览器两用户各读各的键 ——
  const store = new Map<string, string>();
  const LS_VI = 'owlagent.voiceInput';
  const get = (k: string): string | null => (store.has(k) ? (store.get(k) as string) : null); // 缺失＝null，与 localStorage.getItem 契约一致
  // alice 开了语音输入（只写自己作用域的键，绝不回写全局）
  const scAlice = makeUserScope('alice');
  store.set(scopedKey(LS_VI, scAlice), '1');
  // bob 从没设过、历史全局也没有 → 绝不因 alice 开着就被打开
  const scBob = makeUserScope('bob');
  assert.notEqual(scAlice, scBob, '不同用户作用域不同');
  assert.equal(pickVoiceInput(get(scopedKey(LS_VI, scBob)), get(LS_VI)), false, '★串台防线：alice 开了语音输入，bob 绝不跟着被打开');
  // alice 自己关掉、且升级前全局曾是开：alice 以自己为准＝关；bob 没设过＝首次迁移全局为开；两人各记各的、互不影响
  store.set(scopedKey(LS_VI, scAlice), '0');
  store.set(LS_VI, '1');
  assert.equal(pickVoiceInput(get(scopedKey(LS_VI, scAlice)), get(LS_VI)), false, 'alice 自己关了→就是关（不被全局 1 覆盖）');
  assert.equal(pickVoiceInput(get(scopedKey(LS_VI, scBob)), get(LS_VI)), true, 'bob 没设过→首次迁移历史全局 1 为开，与 alice 各记各的、互不影响');

  // —— 源码门禁：app.ts 写盘只写**用户作用域键**、绝不回写裸全局键；重载走 pickVoiceInput；applyVoiceScope 注入 userScope ——
  const app = fs.readFileSync(new URL('../../frontend/src/stores/app.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import \{[^}]*\bmakeUserScope\b[^}]*\bpickVoiceInput\b[^}]*\} from '\.\.\/utils\/voicescope'/.test(app), 'app.ts 必须用 utils/voicescope 的 makeUserScope+pickVoiceInput（同一逻辑只留一处）');
  assert.ok(app.includes('userScope:'), 'app store 必须有用户级作用域态 userScope');
  assert.ok(app.includes('this.userScope = makeUserScope('), 'applyVoiceScope 必须注入 userScope（据登录用户名分区）');
  assert.ok(app.includes('setItem(scopedKey(LS.voiceInput, this.userScope)'), '语音输入写盘必须写**用户作用域键**（绝不回写裸全局键，否则换用户又共用一个开关）');
  assert.ok(!/localStorage\.setItem\(LS\.voiceInput,/.test(app), '★绝不能再有"写裸全局 LS.voiceInput"的写盘（那正是不同用户共用一个开关的病根）');
  assert.ok(app.includes('pickVoiceInput('), '重载语音输入初值必须走 pickVoiceInput（隔离+迁移同一套口径）');
});

// —— 媒体交付物呈现 isAudioDoc / videoFileName 收拢成独立小件并真跑钉死（补真跑校验）——
//   isAudioDoc 决定生成的音乐/语音要不要在对话窗口里直接内联播放（认音频三管齐下：mime / ext / 文件名尾巴）；
//   videoFileName 给只存了 URL 的生成视频起个像样的下载名（去查询串 / 解码中文 / 认扩展名 / 兜底 / 坏串绝不抛异常）。
//   此前单独嵌在视图里、没有自动体检——漏个音频扩展名、或把「去查询串」那步动坏，坑就无声复发。改坏任一条＝当场红灯。
test('媒体交付物呈现 isAudioDoc / videoFileName：音频三管齐下判定·下载名去查询串解中文兜底不抛异常（补真跑校验）', async () => {
  const { isAudioDoc, videoFileName } = await import('../../frontend/src/utils/mediaDoc.js');

  // —— isAudioDoc：mime / ext / 文件名尾巴，任一命中即音频 ——
  assert.equal(isAudioDoc({ mime: 'audio/mpeg' }), true, 'mime 以 audio/ 开头 → 音频');
  assert.equal(isAudioDoc({ mime: 'AUDIO/WAV' }), true, 'mime 大小写不敏感');
  assert.equal(isAudioDoc({ ext: 'mp3' }), true, 'ext 命中 → 音频');
  assert.equal(isAudioDoc({ ext: '.WAV' }), true, 'ext 带点、大写都认');
  assert.equal(isAudioDoc({ name: '晚风里.mp3' }), true, 'ext 字段缺失 → 从文件名尾巴兜底认');
  assert.equal(isAudioDoc({ mime: 'video/mp4', ext: 'mp4', name: 'clip.mp4' }), false, '视频不是音频');
  assert.equal(isAudioDoc({ name: '合同.docx' }), false, '文档不是音频');
  assert.equal(isAudioDoc({}), false, '空信息 → 不当音频（宁可给下载，不误内联）');

  // —— videoFileName：取路径末段、去查询串/井号、解码中文、认扩展名、兜底、坏串不抛 ——
  assert.equal(videoFileName('/api/media/abc.mp4'), 'abc.mp4', '带扩展名的末段原样取');
  assert.equal(videoFileName('/api/media/abc.mp4?token=xyz'), 'abc.mp4', '去掉查询串');
  assert.equal(videoFileName('/api/media/abc.mp4#t=1'), 'abc.mp4', '去掉井号锚点');
  assert.equal(videoFileName('/api/media/' + encodeURIComponent('晚风') + '.mp4'), '晚风.mp4', '编码过的中文解回来');
  assert.equal(videoFileName('/api/media/noext'), 'noext.mp4', '末段没扩展名 → 补 .mp4');
  assert.equal(videoFileName(''), '视频.mp4', '空串 → 兜底「视频.mp4」');
  assert.equal(videoFileName('/api/media/%zz.mp4'), '视频.mp4', '坏编码绝不抛异常 → 兜底「视频.mp4」');
});

// —— PPT「右击下载卡·在线编辑」入口判定 isPptDoc 真跑钉死（与 isAudioDoc 同款三管齐下）——
//   isPptDoc 决定一张下载卡右键要不要弹「PPT · 在线编辑」面板：只有 PPT（.pptx）才弹，Word/Excel/PDF 等一律不弹（点击即下载不变）。
//   认得严一点＝绝不把普通文档误判成可在线编辑的 PPT（误弹会让用户以为 Word 也能改版式）。三管齐下：mime / ext / 文件名尾巴任一命中。
//   此前无此件——新增「右击成品即改」的入口闸；漏个判定或放宽成误弹＝当场红灯。
test('PPT 在线编辑入口 isPptDoc：演示文稿三管齐下判定·非 PPT 一律不弹（真跑校验）', async () => {
  const { isPptDoc } = await import('../../frontend/src/utils/mediaDoc.js');

  // —— 命中：mime / ext / 文件名尾巴，任一即 PPT ——
  assert.equal(
    isPptDoc({ mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }),
    true,
    'pptx 标准 mime → PPT',
  );
  assert.equal(isPptDoc({ mime: 'application/vnd.ms-powerpoint' }), true, '老 ppt mime → PPT');
  assert.equal(isPptDoc({ ext: 'pptx' }), true, 'ext=pptx → PPT');
  assert.equal(isPptDoc({ ext: '.PPTX' }), true, 'ext 带点、大写都认');
  assert.equal(isPptDoc({ ext: 'ppt' }), true, 'ext=ppt（老格式）→ PPT');
  assert.equal(isPptDoc({ name: '季度汇报.pptx' }), true, 'ext 字段缺失 → 从文件名尾巴兜底认');
  assert.equal(isPptDoc({ name: '路演.PPT' }), true, '文件名尾巴 .PPT 大写也认');

  // —— 不命中：其它文档一律不弹（保持点击即下载）——
  assert.equal(isPptDoc({ mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx', name: '合同.docx' }), false, 'Word 不是 PPT');
  assert.equal(isPptDoc({ ext: 'xlsx', name: '报表.xlsx' }), false, 'Excel 不是 PPT');
  assert.equal(isPptDoc({ mime: 'application/pdf', ext: 'pdf', name: '说明书.pdf' }), false, 'PDF 不是 PPT');
  assert.equal(isPptDoc({ name: '模板.pptx.bak' }), false, '尾巴不是 .pptx（.bak）→ 不误判');
  assert.equal(isPptDoc({}), false, '空信息 → 不当 PPT（不误弹）');
});

// —— PPT 在线编辑·表格「点单元格直接改」（补齐「制作能出表格、编辑却改不了单元格」的对齐缺口）——
//   「制作 PPT」会产出带原生表格的页，引擎把它反读成 [[单元格,…],…] 的二维字符串数组随 page.tables/page.table 下发，
//   并给整张表盖一个数字身份 oid（＝表格 shape_id·页内唯一）。过去在线编辑对这类页只让点文字框改字、**表格里一个数字都点不动**。
//   现在统一到「点单元格直接改」：直读成品态（previewIsPristine）下预览里每个单元格都可点着改，失焦/回车即按
//   (页, oid, 行, 列) 记一条待写回，另存时引擎按格分毫不差写回真 pptx（只换那一格文字、保留格样式、其余分毫不动），
//   与文字框「点框直接改」同一套口径——这正是「都补上·统一点改」里表格这一环。
//   utils/pptTableEdit.normalizeTable 仍在回传前把表格规整成矩形全字符串网格（反读回来参差/含数字的也对齐），
//   保证 (行,列) 索引落到真实那一格、往返不错位；增删行/列纯变换保留着（供结构编辑复用），故一并真跑守形。
//   ① 真跑纯函数（tsx 直接执行，无浏览器也能证逻辑对）：规整幂等、参差补齐、增删守形、绝不删成 0 行/0 列。
//   ② 源码门禁·整条「点单元格→按格写回」链路逐环钉死：预览组件把带 oid 的表格单元格做成可点改并抛 cellEdit，
//      面板据此按 (页,oid,行,列) 记待写回，后端把 row/col 一路带到引擎——缺一环即红，绝不悄悄断链。
test('PPT 在线编辑·表格「点单元格直接改」：表格规整/增删纯函数真跑 + 点格→写回全链接线在位（制作出的表格·点单元格就能改·按格分毫不差写回）', async () => {
  const { normalizeTable, tableColCount, tableAddRow, tableDeleteRow, tableAddCol, tableDeleteCol } =
    await import('../../frontend/src/utils/pptTableEdit.js');

  // ① 规整：非数组 / 空 → []；参差短行按最长列补空串对齐；单元格一律强制成字符串（数字也转文本，供 <input> 绑定）
  assert.deepEqual(normalizeTable(undefined), [], '非数组 → 空表');
  assert.deepEqual(normalizeTable([]), [], '空数组 → 空表');
  assert.deepEqual(normalizeTable('nope' as unknown), [], '不是数组的东西 → 空表（绝不炸）');
  assert.deepEqual(
    normalizeTable([['季度', '营收'], ['Q1']]),
    [['季度', '营收'], ['Q1', '']],
    '参差行按最长列补空串对齐（矩形化，反读回来的残缺表也能编辑）',
  );
  assert.deepEqual(
    normalizeTable([[1, 2, 3], [4, null, 6]]),
    [['1', '2', '3'], ['4', '', '6']],
    '单元格强制成字符串：数字转文本、null→空串',
  );
  assert.deepEqual(
    normalizeTable([['a', 'b'], 'x' as unknown, ['c', 'd']]),
    [['a', 'b'], ['c', 'd']],
    '非数组的行剔除，其余照常规整（脏数据不带崩）',
  );
  // 幂等：规整过的再规整、值不变（面板载入规整一次，之后增删都保矩形）
  const once = normalizeTable([['季度', '营收'], ['Q1']]);
  assert.deepEqual(normalizeTable(once), once, '规整幂等（规整过的再规整值不变）');

  // ② 列数
  assert.equal(tableColCount([]), 0, '空表 0 列');
  assert.equal(tableColCount([['a', 'b', 'c']]), 3, '取首行列数');

  // ③ 加行：默认追加到末尾、补一整行空串、保持矩形；at 指定则插在该行之后
  const t0 = [['季度', '营收'], ['Q1', '100']];
  const r1 = tableAddRow(t0);
  assert.equal(r1.length, 3, '加一行 → 行数 +1');
  assert.deepEqual(r1[2], ['', ''], '新行是整行空串、列数与全表一致（矩形不破）');
  assert.deepEqual(t0, [['季度', '营收'], ['Q1', '100']], '★纯函数：原表不动（返回新表·便于赋值回去触发重渲）');
  const r1b = tableAddRow(t0, 0);
  assert.deepEqual(r1b, [['季度', '营收'], ['', ''], ['Q1', '100']], 'at=0 → 插在第 0 行之后');

  // ④ 加列：每行都补一格空串、保持矩形
  const c1 = tableAddCol(t0);
  assert.equal(tableColCount(c1), 3, '加一列 → 列数 +1');
  assert.ok(c1.every((r) => r.length === 3), '每行都补齐到新列数（矩形不破）');
  assert.deepEqual(c1[0], ['季度', '营收', ''], '新列在末尾、补空串');

  // ⑤ 删行/删列：正常缩一行/一列且保持矩形
  assert.deepEqual(tableDeleteRow([['h1', 'h2'], ['a', 'b'], ['c', 'd']], 1), [['h1', 'h2'], ['c', 'd']], '删中间那行');
  const dc = tableDeleteCol([['h1', 'h2', 'h3'], ['a', 'b', 'c']], 1);
  assert.deepEqual(dc, [['h1', 'h3'], ['a', 'c']], '删中间那列（每行都少一格、仍矩形）');

  // ⑥ ★底线：绝不把表删成 0 行 / 0 列（只剩一行删行、只剩一列删列 → 原样返回，重渲时绝不凭空丢整张表）
  assert.deepEqual(tableDeleteRow([['只剩这一行']], 0), [['只剩这一行']], '只剩 1 行 → 不删（守住至少 1 行）');
  assert.deepEqual(tableDeleteCol([['只剩这一列'], ['a']], 0), [['只剩这一列'], ['a']], '只剩 1 列 → 不删（守住至少 1 列）');
  assert.deepEqual(tableDeleteRow([['a', 'b']], 5), [['a', 'b']], '越界行号 → 原样返回（不崩不误删）');
  assert.deepEqual(tableDeleteCol([['a', 'b']], -1), [['a', 'b']], '越界列号 → 原样返回');

  // ⑦ 源码门禁·整条「点单元格→按格写回」链路逐环钉死（CRLF 归一后按源码断言，缺一环即红、绝不悄悄断链）：
  const readSrc = (rel: string) =>
    fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const panel = readSrc('../../frontend/src/components/PptEditPanel.vue');
  const slideView = readSrc('../../frontend/src/components/PptSlideView.vue');
  const chatApi = readSrc('../../frontend/src/api/chat.ts');
  const backendRoutes = readChatFamilySrc();

  // a) 类型层：写回项带上可选 row/col（＝单元格编辑），表格元素带 oid（＝点得着哪张表）
  assert.ok(
    /interface PptWriteEdit[\s\S]*?row\?: number[\s\S]*?col\?: number/.test(chatApi),
    'PptWriteEdit 必须带可选 row/col（单元格编辑按格写回；缺省＝整框编辑·零回归）',
  );
  assert.ok(
    /interface PptItemTable[\s\S]*?oid\?: number/.test(chatApi),
    'PptItemTable 必须带 oid（表格数字身份·让每个单元格都点得着改）',
  );

  // b) 预览组件：带 oid 的表格单元格做成可点改（contenteditable），失焦/回车抛 cellEdit(oid,行,列,文本)
  assert.ok(slideView.includes('cellEdit'), '预览必须抛 cellEdit 事件（把单元格改动交外层按格写回）');
  assert.ok(slideView.includes('isEditableCell'), '预览必须按「表格带 oid 且可编辑」判定单元格可否点改（认不得不放开·§5g）');
  assert.ok(slideView.includes('contenteditable'), '单元格必须做成 contenteditable（点着直接改·与文字框同一套点改体验）');
  assert.ok(slideView.includes('onSlideCellBlur'), '单元格失焦/回车必须提交本格（读 innerText 抛 cellEdit）');

  // c) 面板：接住 cellEdit、按 (页, oid, 行, 列) 记一条待写回（键带 row/col，与整框编辑 `${page}:${oid}` 天然不撞）
  assert.ok(
    panel.includes('@cell-edit') && panel.includes('onSlideCellEdit'),
    '面板必须接住预览的 cell-edit 并交 onSlideCellEdit 处理（点格改动才落得进待写回）',
  );
  assert.ok(
    panel.includes('${page}:${oid}:${row}:${col}'),
    '待写回必须按 (页,oid,行,列) 四段键记录（同格多改覆盖、与整框编辑键不撞）',
  );
  assert.ok(
    panel.includes('text: val, row, col'),
    '记进待写回的编辑项必须带 row+col（否则到了后端又被当整框编辑、单元格白改）',
  );
  assert.ok(
    panel.includes("from '../utils/pptTableEdit'") && panel.includes('normalizeTable'),
    '面板必须仍走 utils/pptTableEdit.normalizeTable 规整表格（保 (行,列) 落到真实格·往返不错位）',
  );

  // d) 后端：把 row/col 一路带到引擎（此前 /ppt/write 与就地重绘会把 row/col 抹掉→单元格编辑到不了引擎）
  assert.ok(
    backendRoutes.includes('normalizePptWriteEdits'),
    '后端必须有统一的写回项规整（/ppt/write 与就地重绘共用·同一逻辑只留一处）',
  );
  assert.ok(
    /normalizePptWriteEdits[\s\S]*?out\.row = row[\s\S]*?out\.col = col/.test(backendRoutes),
    '后端规整必须把合法 row/col 带上（单元格编辑才能到达引擎按格写回）',
  );
  const writeUses = (backendRoutes.match(/normalizePptWriteEdits\(body\.edits\)/g) || []).length;
  assert.ok(
    writeUses >= 2,
    '/ppt/write 与 /ppt/redraw-bg-inplace 都必须走 normalizePptWriteEdits（两条写回口径一致·都带得动 row/col）',
  );
});

// —— PPT 在线编辑·图表数据编辑（补齐「制作能出图表、编辑却改不了一个数字」的对齐缺口）——
//   「制作 PPT」会产出原生可编辑图表（柱/条/折线/面积/饼/环/雷达），引擎把它反读成 {type,title,cats,series} 随
//   page.charts/page.chart 下发；过去在线编辑对这类页「结构锁定」只让改要点、**改不了图表里一个数字**——修一格得整份重做。
//   utils/pptChartEdit 把图表规整成「类别×系列」可编辑网格并提供改类型/增删类别·系列的纯变换，让在线编辑也能像制作时一样改图表；
//   改完原样走 pages_to_markdown 往返回同一套渲染。这套规整必须守住引擎图表 Markdown 往返的三条铁律（不然改的数字回成品就错位/丢系列）：
//     ① 每个数值都是干净数字串（空/非数字→'0'）——绝不留空，否则 _chart_numbers 抽数跳过空 token 致整行左移错位。
//     ② 每个类别非空、且不含引擎 _split_cats 的分隔符（,，、|/；;）——否则重解析被切成多类、类别轴错乱。
//     ③ 每个系列名非空、不含 :：=、≤24 字——否则 `^名: 值` 解析匹配不上、整条系列被丢。
//   ① 真跑纯函数（tsx 直接执行）：规整/兜底/增删守形/幂等 + 上面三条不变量逐条断言；② 源码门禁：面板真导入并接线。
test('PPT 在线编辑·图表数据编辑：规整/改类型/增删纯函数真跑 + 面板接线在位（制作出的图表·编辑改得动·往返不错位不丢系列）', async () => {
  const {
    normalizeChart, chartNumStr, chartCatStr, chartSeriesName,
    chartAddCat, chartDeleteCat, chartAddSeries, chartDeleteSeries, chartSetType,
    chartCatCount, chartSeriesCount, chartTypeGroups, CHART_TYPE_OPTIONS,
  } = await import('../../frontend/src/utils/pptChartEdit.js');

  const SEP = /[,，、|/；;]/; // 引擎 _split_cats 的类别分隔符：类别标签里绝不能出现它们
  const NUM = /^-?\d+(\.\d+)?$/; // 干净数字串：连科学计数法都不许留（否则被引擎数字正则切碎）

  // ① 数值 → 干净数字串：数字/字符串都规范化，空/非数字兜成 '0'，输出恒满足 NUM（这条守铁律①）
  assert.equal(chartNumStr(12), '12', '整数去小数尾');
  assert.equal(chartNumStr(12.0), '12', '12.0 → 12');
  assert.equal(chartNumStr('2.5'), '2.5', '小数字符串保留');
  assert.equal(chartNumStr(-3), '-3', '负数保留');
  assert.equal(chartNumStr(''), '0', '空 → 0（绝不留空致抽数左移）');
  assert.equal(chartNumStr('abc'), '0', '非数字 → 0');
  assert.equal(chartNumStr(null), '0', 'null → 0');
  assert.equal(chartNumStr('1e3'), '1000', '科学计数法字符串铺平成十进制');
  for (const v of [0, 7, -8.25, '3.14', '', 'x', 1000000, '0', 1e3]) {
    assert.ok(NUM.test(chartNumStr(v)), `chartNumStr(${JSON.stringify(v)}) 必须是干净数字串（不留科学计数法/空串）`);
  }

  // ② 类别标签 → 非空、无分隔符（这条守铁律②）
  assert.equal(chartCatStr('甲、乙'), '甲 乙', '、分隔符替成空格（免被 _split_cats 切成两类）');
  assert.equal(chartCatStr('a,b/c'), 'a b c', '逗号/斜杠都替空格');
  assert.equal(chartCatStr('', 2), '类别3', '空类别 → 兜「类别N」（N=idx+1，绝不留空）');
  assert.ok(!SEP.test(chartCatStr('x;y，z|w')), '规整后绝不含任何类别分隔符');

  // ③ 系列名 → 非空、不含 :：=、≤24（这条守铁律③）
  assert.equal(chartSeriesName('销:量'), '销量', '冒号剥掉（免 `^名: 值` 解析错乱）');
  assert.equal(chartSeriesName('a=b：c'), 'abc', '= 和全角冒号都剥掉');
  assert.equal(chartSeriesName('', 1), '系列2', '空系列名 → 兜「系列N」');
  assert.equal(chartSeriesName('一二三四五六七八九十一二三四五六七八九十一二三四五六').length, 24, '超 24 字截断到 24');

  // ④ normalizeChart：任意脏输入 → 可编辑、可安全往返的规格（至少 1 类 1 系列、值全字符串）
  const empty = normalizeChart(undefined);
  assert.equal(empty.type, 'column', '空输入默认柱状图');
  assert.deepEqual(empty.cats, ['类别1'], '空输入至少 1 类');
  assert.equal(empty.series.length, 1, '空输入至少 1 系列（绝不空图）');
  assert.deepEqual(empty.series[0][1], ['0'], '兜底系列值对齐类别数、全 0');

  // 数字值 → 字符串；类型保留（连引擎少见类型都不改）
  const n1 = normalizeChart({ type: 'stacked_area', title: '趋势', cats: ['a', 'b'], series: [['额', [1, 2]]] });
  assert.equal(n1.type, 'stacked_area', '引擎给的少见类型原样保留（绝不悄悄换成 column）');
  assert.deepEqual(n1.series[0][1], ['1', '2'], '数字值统一转字符串（供 v-model 编辑）');

  // 系列值对齐类别数：短补 '0'、长截断；中间空位不塌（借规整补 0 而非留空）
  const n2 = normalizeChart({ cats: ['a', 'b', 'c'], series: [['短', [5]], ['长', [1, 2, 3, 4, 5]]] });
  assert.deepEqual(n2.series[0][1], ['5', '0', '0'], '短系列补 0 到类别数');
  assert.deepEqual(n2.series[1][1], ['1', '2', '3'], '长系列截断到类别数（绝不错位）');

  // 三条不变量：喂一份要犯全部三个坑的脏规格，规整后必须全干净
  const dirty = normalizeChart({
    type: '',
    cats: ['华东,华南', '', '甲、乙'],
    series: [['占:比＝1', ['', 'x', '3.5']], ['名字长得离谱一二三四五六七八九十一二三四五六七八九十', [1]]],
  });
  assert.ok(dirty.cats.every((c) => c.length > 0 && !SEP.test(c)), '每个类别非空且无分隔符（铁律②）');
  assert.ok(
    dirty.series.every(([nm]) => nm.length > 0 && nm.length <= 24 && !/[:：=]/.test(nm)),
    '每个系列名非空、≤24、无 :：=（铁律③）',
  );
  assert.ok(dirty.series.every(([, vals]) => vals.every((v) => NUM.test(v))), '每个数值都是干净数字串（铁律①）');
  assert.ok(dirty.series.every(([, vals]) => vals.length === dirty.cats.length), '每条系列长度都对齐类别数');

  // 幂等：规整过的再规整、值不变（面板载入规整一次，之后增删都保这套形态）
  const g = normalizeChart({ cats: ['a', 'b'], series: [['s', [1, 2]]] });
  assert.deepEqual(normalizeChart(g), g, '规整幂等');

  // ⑤ 增删类别/系列：都返回新规格、守住至少 1 类 1 系列
  const base = normalizeChart({ cats: ['a', 'b'], series: [['甲', [1, 2]], ['乙', [3, 4]]] });
  assert.equal(chartCatCount(chartAddCat(base)), 3, '加一类别 → 类别数 +1');
  assert.ok(chartAddCat(base).series.every(([, v]) => v.length === 3), '加类别后每条系列都补一格（对齐）');
  assert.equal(chartCatCount(chartDeleteCat(base, 0)), 1, '删一类别 → 类别数 -1');
  assert.equal(chartSeriesCount(chartAddSeries(base)), 3, '加一系列 → 系列数 +1');
  assert.ok(chartAddSeries(base).series[2][1].length === 2, '新系列值对齐类别数、全 0');
  assert.equal(chartSeriesCount(chartDeleteSeries(base, 0)), 1, '删一系列 → 系列数 -1');

  // ★底线：绝不把图删成 0 类 / 0 系列（只剩 1 类删类、只剩 1 系列删系列 → 原样返回规整副本）
  const one = normalizeChart({ cats: ['独苗'], series: [['唯一', [7]]] });
  assert.equal(chartCatCount(chartDeleteCat(one, 0)), 1, '只剩 1 类 → 不删（守住至少 1 类，重渲绝不丢整图）');
  assert.equal(chartSeriesCount(chartDeleteSeries(one, 0)), 1, '只剩 1 系列 → 不删（守住至少 1 系列）');

  // ⑥ 换类型：只改 type、数据分毫不动
  const typed = chartSetType(base, 'line');
  assert.equal(typed.type, 'line', '类型换成 line');
  assert.deepEqual(typed.cats, base.cats, '换类型不动类别');
  assert.deepEqual(typed.series, base.series, '换类型不动一个数字');

  // ⑥b 「换类型」下拉：制作 PPT 内置的堆积/柱线组合等格式，在线编辑也要能一键切过去（与制作对齐）；
  //    但只列「无损往返」的类型——百分比堆积经往返会漂成普通柱（引擎实测），点了切不过去，故从源头不提供（§5g）。
  const typeIds = (CHART_TYPE_OPTIONS as { id: string }[]).map((o) => o.id);
  for (const must of ['column', 'bar', 'line', 'area', 'pie', 'doughnut', 'radar', 'stacked_column', 'stacked_bar', 'stacked_area', 'combo']) {
    assert.ok(typeIds.includes(must), `换类型下拉必须提供「${must}」（制作内置的格式·编辑里也要有·且无损往返）`);
  }
  for (const nope of ['stacked_column_100', 'stacked_area_100']) {
    assert.ok(!typeIds.includes(nope), `换类型下拉绝不提供「${nope}」（往返会漂成普通柱·点了切不过去·别让用户踩空）`);
  }
  // 下拉分组（基础/堆积/组合）齐全；当前是不在清单里的少见类型时，末尾补「当前」组原样带上（绝不悄悄换掉引擎给的类型）
  const grpNames = chartTypeGroups('column').map((g: { name: string }) => g.name);
  assert.deepEqual(grpNames, ['基础', '堆积', '组合'], '常用类型分三组：基础/堆积/组合');
  const withExotic = chartTypeGroups('stacked_column_100');
  assert.ok(
    withExotic.some((g: { opts: { id: string }[] }) => g.opts.some((o) => o.id === 'stacked_column_100')),
    '当前图表若是清单外的少见类型，下拉要原样带上它（保底·绝不因没列而悄悄改掉）',
  );

  // ⑦ 源码门禁：面板真导入这套工具、真把可编辑图表网格接进内容页、且回传前经 pagesForSend 落定干净形态
  const panelC = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(panelC.includes("from '../utils/pptChartEdit'"), '图表编辑必须走 utils/pptChartEdit（同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(panelC.includes('editableCharts'), '内容页必须暴露 editableCharts（把 page.charts/page.chart 变成可编辑网格）');
  assert.ok(panelC.includes('normalizeChart'), '载入时必须规整图表（反读回来值是数字/参差的也能直接编辑）');
  assert.ok(
    panelC.includes('chartSetType') && panelC.includes('chartAddCat') && panelC.includes('chartDeleteCat') &&
      panelC.includes('chartAddSeries') && panelC.includes('chartDeleteSeries'),
    '改类型 + 增删类别/系列五个动作都要接进面板（图表编辑才完整）',
  );
  assert.ok(
    panelC.includes('chartTypeGroups') && panelC.includes('optgroup'),
    '换类型下拉必须走分组的 chartTypeGroups + <optgroup>（基础/堆积/组合分组挑·制作内置的堆积/组合格式编辑里也切得动）',
  );
  assert.ok(panelC.includes('pagesForSend'), '回传后端前必须过 pagesForSend 落定干净规格（预览/另存/重绘同一口径，绝不让编辑中途的脏值漏到引擎错位）');
  assert.ok(panelC.includes('pe-cc-val'), '必须有数值输入格（v-model 逐格改图表里的数字）');
});

// —— PPT 在线编辑·整页重排（补齐「可视化逐页只能改文字/换版式，却挪不动一整页」的缺口）——
//   可视化逐页此前已能改文字 / 换版式 / 改图表 / 单页重绘背景，唯独**挪页**要退回「直接改大纲」剪贴文字——很别扭。
//   utils/pptDeckOps 给它补上「新增一页 / 上移 / 下移 / 复制此页 / 删除此页」五个整页动作：纯下标算术（在 survivingIdx 这条
//   「可见页序列」上挪位、在 pages 数组上增删），把新的整份 pages 与「操作后回选哪一源页下标」一起返回，接回与「换版式」同一条
//   「记 pendingSelectPageIdx → 消费 → 落地」重排链。铁律极易被改坏、逐条钉死：
//     ① 绝不删成 0 张内容页（只剩 1 张 → 不删、changed=false）② 到顶再上移 / 到底再下移 → 不动
//     ③ 复制 = 深克隆整页（改副本绝不牵连原页）④ selectPageIdx 恒指向**新** pages 里那页（删后左移也算准，视觉不跳页）
//     ⑤ 原 pages 绝不就地改（便于面板做撤销快照）⑥ 新增一页必自带能渲出幻灯片的种子内容（否则 hasContent 判空、
//     survivingIdx 滤掉、点了「新增」却什么都不出现）。① 真跑纯函数；② 源码门禁：面板真导入并接线、且只对自研 PPT 开放。
test('PPT 在线编辑·整页重排＋新增一页：新增/上移/下移/复制/删除纯函数真跑 + 面板接线在位（可视化逐页挪得动整页·增得了新页·不删空·深克隆·回选准）', async () => {
  const { moveContentPage, reorderContentPage, duplicateContentPage, deleteContentPage, insertContentPage, newContentPage, canDeleteContentPage } =
    await import('../../frontend/src/utils/pptDeckOps.js');

  // 造一份三页 deck（每次新建·便于验「原 pages 不被就地改」）；survivingIdx 由调用方（面板）给，本模块不重判内容。
  const mk = () => [
    { title: 'A', bullets: [{ text: 'aa' }] },
    { title: 'B', bullets: [{ text: 'bb' }] },
    { title: 'C', bullets: [{ text: 'cc' }] },
  ];
  const titles = (ps: { title?: string }[]) => ps.map((p) => p.title);

  // ① 上移 / 下移：在全内容页上就是相邻对调；被移动的那页 selectPageIdx 指向它的新下标（回选准·铁律④）
  const up = moveContentPage(mk(), [0, 1, 2], 1, 'up'); // 把 B 上移
  assert.deepEqual(titles(up.pages), ['B', 'A', 'C'], '上移 B → B 到最前');
  assert.equal(up.selectPageIdx, 0, '上移后回选 B（现在下标 0）');
  assert.equal(up.changed, true, '真的动了');
  const down = moveContentPage(mk(), [0, 1, 2], 1, 'down'); // 把 B 下移
  assert.deepEqual(titles(down.pages), ['A', 'C', 'B'], '下移 B → B 到最后');
  assert.equal(down.selectPageIdx, 2, '下移后回选 B（现在下标 2）');

  // ② 到顶再上移 / 到底再下移 → 原样返回、不动（铁律②）
  const topUp = moveContentPage(mk(), [0, 1, 2], 0, 'up');
  assert.equal(topUp.changed, false, '第一页再上移 → 不动');
  assert.deepEqual(titles(topUp.pages), ['A', 'B', 'C'], '到顶上移·顺序不变');
  assert.equal(topUp.selectPageIdx, 0, '到顶上移·仍选原页');
  const botDown = moveContentPage(mk(), [0, 1, 2], 2, 'down');
  assert.equal(botDown.changed, false, '最后一页再下移 → 不动');

  // ③ 挪页跨过「空页」（不渲的页）：survivingIdx 只含 [0,2]，把 A 下移应跨过中间空页、落到 C 之后（空页原地不动）
  const skip = moveContentPage(
    [{ title: 'A' }, { title: 'X' /* 空页·不在 surv */ }, { title: 'C' }],
    [0, 2],
    0,
    'down',
  );
  assert.deepEqual(titles(skip.pages), ['C', 'X', 'A'], 'A 下移跨过空页 X、落到 C 之后（空页 X 原地不动）');
  assert.equal(skip.selectPageIdx, 2, '跨空页下移后回选 A（现在下标 2）');

  // ③b 拖拽重排 reorderContentPage（用户续「继续优化」：上移/下移一格一格挪太慢，拖着缩略图一步拉到想要的位置）——
  //   语义＝在「可见页序列」上把被拖页取出、插到落点页位置（其余可见页顺次让位）；空页原地不动；回选被拖那页新下标（视觉不跳页）。
  const mk4 = () => [
    { title: 'A', bullets: [{ text: 'a' }] },
    { title: 'B', bullets: [{ text: 'b' }] },
    { title: 'C', bullets: [{ text: 'c' }] },
    { title: 'D', bullets: [{ text: 'd' }] },
  ];
  // 把第一张 A 一步拖到末张 D 的位置：A 落到最后、其余顺次上移；回选 A（新下标 3）
  const dragToEnd = reorderContentPage(mk4(), [0, 1, 2, 3], 0, 3);
  assert.deepEqual(titles(dragToEnd.pages), ['B', 'C', 'D', 'A'], '把 A 拖到末位 → A 落到最后（一步到位·非一格一格挪）');
  assert.equal(dragToEnd.selectPageIdx, 3, '拖拽后回选被拖的 A（现下标 3·视觉不跳页）');
  assert.equal(dragToEnd.changed, true, '拖拽真的动了');
  // 把末张 D 一步拖到首位 A 的位置：D 落到最前、其余顺次下移；回选 D（新下标 0）
  const dragToTop = reorderContentPage(mk4(), [0, 1, 2, 3], 3, 0);
  assert.deepEqual(titles(dragToTop.pages), ['D', 'A', 'B', 'C'], '把 D 拖到首位 → D 落到最前');
  assert.equal(dragToTop.selectPageIdx, 0, '拖拽后回选被拖的 D（现下标 0）');
  // 把中间 B 一步拖到末位 D 的位置：B 取出、插到末尾
  const dragMid = reorderContentPage(mk4(), [0, 1, 2, 3], 1, 3);
  assert.deepEqual(titles(dragMid.pages), ['A', 'C', 'D', 'B'], '把 B 拖到末位 → 其余顺次让位');
  assert.equal(dragMid.selectPageIdx, 3, '回选被拖的 B（现下标 3）');
  // 相邻拖拽＝上移/下移的特例：拖到相邻页与 moveContentPage 结果完全一致（同一逻辑只留一处·门禁真跑证等价·moveContentPage 已委托它）
  const dragAdj = reorderContentPage(mk4(), [0, 1, 2, 3], 2, 1); // 把 C 拖到它上一张 B 的位置＝上移 C
  const moveAdj = moveContentPage(mk4(), [0, 1, 2, 3], 2, 'up');
  assert.deepEqual(titles(dragAdj.pages), titles(moveAdj.pages), '拖到相邻页与「上移」结果一致（上下移正是拖拽的相邻特例）');
  assert.equal(dragAdj.selectPageIdx, moveAdj.selectPageIdx, '拖到相邻页与「上移」回选下标也一致');
  // 拖到自己头上 / 被拖或落点是非内容页（不在可见序列）→ 原样返回、不动（封面/目录/结尾拖不起、也不作落点）
  assert.equal(reorderContentPage(mk4(), [0, 1, 2, 3], 2, 2).changed, false, '拖到自己头上 → 不动');
  assert.equal(reorderContentPage(mk4(), [0, 1, 2, 3], 9, 1).changed, false, '被拖页不在可见序列（非内容页）→ 不动');
  assert.equal(reorderContentPage(mk4(), [0, 1, 2, 3], 1, 9).changed, false, '落点不在可见序列（非内容页）→ 不动');
  // 跨「空页」拖拽：surv=[0,2,3]（下标 1 是不渲的空页 X），把 A 拖到 D 的位置 → 可见顺序变 C D A、空页 X 原地不动
  const dragSkip = reorderContentPage([{ title: 'A' }, { title: 'X' }, { title: 'C' }, { title: 'D' }], [0, 2, 3], 0, 3);
  assert.deepEqual(titles(dragSkip.pages), ['C', 'X', 'D', 'A'], '拖拽跨空页：可见页按新序落回各自可见槽位（C D A），空页 X 原地不动');
  assert.equal(dragSkip.selectPageIdx, 3, '跨空页拖拽后回选被拖的 A（现下标 3）');
  // 入参绝不就地改（返回新数组·铁律⑤）
  const reOrig = mk4();
  reorderContentPage(reOrig, [0, 1, 2, 3], 0, 3);
  assert.deepEqual(titles(reOrig), ['A', 'B', 'C', 'D'], '拖拽重排·入参 pages 顺序纹丝不动（新数组返回·不就地改·铁律⑤）');

  // ④ 复制此页：在其后插一份，回选到新复制页；且是**深克隆**——改副本绝不牵连原页（铁律③）
  const src = mk();
  const dup = duplicateContentPage(src, 1); // 复制 B
  assert.deepEqual(titles(dup.pages), ['A', 'B', 'B', 'C'], '复制 B → B 后多一份 B');
  assert.equal(dup.selectPageIdx, 2, '复制后回选新复制出来的那页（下标 2）');
  assert.equal(dup.pages.length, 4, '页数 +1');
  // 深克隆：改新副本的标题 + 内层要点，原 B（下标 1）与入参 src 都纹丝不动
  (dup.pages[2] as { title: string }).title = '改过的副本';
  (dup.pages[2] as { bullets: { text: string }[] }).bullets[0].text = '改过的要点';
  assert.equal((dup.pages[1] as { title: string }).title, 'B', '改副本标题·原 B 标题不受影响（深克隆）');
  assert.equal((dup.pages[1] as { bullets: { text: string }[] }).bullets[0].text, 'bb', '改副本内层要点·原 B 内层不受影响（深克隆·非浅拷贝）');
  assert.equal(src[1].title, 'B', '复制动作·入参 src 绝不被就地改（铁律⑤）');
  assert.equal(src.length, 3, '复制动作·入参 src 长度不变');

  // 复制越界 → 不动
  const dupBad = duplicateContentPage(mk(), 9);
  assert.equal(dupBad.changed, false, '越界复制 → 不动');
  assert.equal(dupBad.pages.length, 3, '越界复制·页数不变');

  // ⑤ 删除此页：删中间页回选顶上来的下一页；删末页回选新的末页；删首页回选新首页（铁律④）
  const delMid = deleteContentPage(mk(), [0, 1, 2], 1); // 删 B
  assert.deepEqual(titles(delMid.pages), ['A', 'C'], '删中间 B → 剩 A C');
  assert.equal(delMid.selectPageIdx, 1, '删中间页·回选顶上来的 C（现在下标 1）');
  const delLast = deleteContentPage(mk(), [0, 1, 2], 2); // 删 C
  assert.deepEqual(titles(delLast.pages), ['A', 'B'], '删末页 C → 剩 A B');
  assert.equal(delLast.selectPageIdx, 1, '删末页·回选新的末页 B（下标 1）');
  const delFirst = deleteContentPage(mk(), [0, 1, 2], 0); // 删 A
  assert.deepEqual(titles(delFirst.pages), ['B', 'C'], '删首页 A → 剩 B C');
  assert.equal(delFirst.selectPageIdx, 0, '删首页·回选新首页 B（下标 0）');

  // 删除跨空页：surv=[0,2]，删 C（下标 2）后回选左移到 A
  const delSkip = deleteContentPage([{ title: 'A' }, { title: 'X' }, { title: 'C' }], [0, 2], 2);
  assert.deepEqual(titles(delSkip.pages), ['A', 'X'], '删 C（含空页 X 的 deck）→ 剩 A X');
  assert.equal(delSkip.selectPageIdx, 0, '删末内容页·回选上一张内容页 A（下标 0，绝不落到空页 X）');

  // ⑥★底线：绝不删成 0 张内容页（只剩 1 张内容页 → 不删·铁律①）
  assert.equal(canDeleteContentPage([0, 1, 2]), true, '多张内容页 → 可删');
  assert.equal(canDeleteContentPage([0]), false, '只剩 1 张内容页 → 不可删');
  assert.equal(canDeleteContentPage([]), false, '0 张内容页 → 不可删');
  const delOnly = deleteContentPage([{ title: '独苗' }], [0], 0);
  assert.equal(delOnly.changed, false, '独苗内容页删不动（守住至少 1 页·铁律①）');
  assert.equal(delOnly.pages.length, 1, '独苗仍在');
  // 含空页但只 1 张内容页：surv=[0]，删那唯一内容页也不许
  const delOnlyWithEmpty = deleteContentPage([{ title: '独苗' }, { title: 'X' }], [0], 0);
  assert.equal(delOnlyWithEmpty.changed, false, '只 1 张内容页（另有空页）→ 那张内容页仍删不动');

  // ⑦ 新增一页（补齐 CRUD 的「增」）：新页自带占位标题＋一条非空要点（newContentPage 的种子·必渲出一张幻灯片·铁律⑥），
  //    恒 changed=true（总归多出一页）；落点＝选中内容页后 / 非内容页时落末张内容页后 / 尾部空页之前。
  const seed = newContentPage();
  assert.ok((seed.title || '').trim().length > 0, '新页种子有标题（非空·才渲得出）');
  assert.ok(
    (seed.bullets || []).some((b: { text?: string }) => (b.text || '').trim()),
    '新页种子有一条非空要点（才过 hasContent、不被空页过滤掉·铁律⑥）',
  );
  // 选中内容页 B（下标 1）→ 新页插在它后面（下标 2），回选到新页
  const insMid = insertContentPage(mk(), [0, 1, 2], 1);
  assert.equal(insMid.changed, true, '新增一页·总归多一页·changed=true');
  assert.equal(insMid.pages.length, 4, '新增一页·页数 +1');
  assert.deepEqual(titles(insMid.pages), ['A', 'B', seed.title, 'C'], '新页插在选中页 B 之后');
  assert.equal(insMid.selectPageIdx, 2, '新增后回选新页（下标 2）');
  // 非内容页选中（targetPageIdx=-1·如封面/目录/结尾）→ 落到最后一张内容页之后（surv=[0,1,2]，末张 C 后＝下标 3）
  const insTail = insertContentPage(mk(), [0, 1, 2], -1);
  assert.deepEqual(titles(insTail.pages), ['A', 'B', 'C', seed.title], '非内容页选中·新页落到末张内容页后');
  assert.equal(insTail.selectPageIdx, 3, '非内容页选中·新增后回选末尾新页（下标 3）');
  // 非内容页选中·deck 尾部还有空页（surv=[0,1]，末张内容页在下标 1）→ 新页插在下标 2、排在尾部空页 X 之前
  const insBeforeEmpty = insertContentPage(
    [{ title: 'A', bullets: [{ text: 'aa' }] }, { title: 'B', bullets: [{ text: 'bb' }] }, { title: 'X' }],
    [0, 1],
    -1,
  );
  assert.deepEqual(titles(insBeforeEmpty.pages), ['A', 'B', seed.title, 'X'], '非内容页选中·新页落在末张内容页后、排在尾部空页之前');
  assert.equal(insBeforeEmpty.selectPageIdx, 2, '回选新页（下标 2）');
  // 新增·入参绝不就地改（铁律⑤）
  const insOrig = mk();
  insertContentPage(insOrig, [0, 1, 2], 1);
  assert.equal(insOrig.length, 3, '新增一页·入参 pages 长度不变（新数组返回·不就地改）');
  assert.deepEqual(titles(insOrig), ['A', 'B', 'C'], '新增一页·入参 pages 顺序纹丝不动');
  // 每次新增各是独立对象（newContentPage 绝不返回共享单例，否则改一张新页会串改另一张）
  const twice = insertContentPage(insMid.pages, [0, 1, 2, 3], -1);
  (twice.pages[twice.selectPageIdx] as { title: string }).title = '改了第二张新页';
  assert.equal(
    (insMid.pages[2] as { title: string }).title,
    seed.title,
    '改第二次新增出来的页·第一次新增的页不受影响（每张新页各是独立对象·非共享单例）',
  );

  // ⑧ 入参绝不就地改（move/delete 都返回新数组·铁律⑤）
  const orig = mk();
  moveContentPage(orig, [0, 1, 2], 1, 'up');
  deleteContentPage(orig, [0, 1, 2], 0);
  assert.deepEqual(titles(orig), ['A', 'B', 'C'], 'move/delete 之后·入参 orig 顺序纹丝不动（新数组返回·不就地改）');
  assert.equal(orig.length, 3, '入参 orig 长度不变');

  // ⑨ 源码门禁：面板真导入这套工具、真接线五个动作、且**只对自研 PPT（canRedesign）**露出（反解的已有 PPT 保持原样·不误开重排）
  const panel = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(panel.includes("from '../utils/pptDeckOps'"), '整页重排必须走 utils/pptDeckOps（同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(
    panel.includes('moveContentPage') && panel.includes('duplicateContentPage') &&
      panel.includes('deleteContentPage') && panel.includes('insertContentPage') && panel.includes('canDeleteContentPage'),
    '五个纯动作（新增/移/复制/删/能否删）都要接进面板',
  );
  assert.ok(
    panel.includes('addSlide') && panel.includes('moveSlide') && panel.includes('duplicateSlide') && panel.includes('deleteSlide'),
    '面板要有新增·上移/下移·复制·删除四个接线处理函数',
  );
  // 用户续「继续优化」：缩略图支持拖拽重排（reorderContentPage 纯函数·走与上移/下移同一条 applyDeckOp 重排链）——接线与「只内容页可拖」都钉死
  assert.ok(panel.includes('reorderContentPage'),
    '拖拽重排必须走纯函数 reorderContentPage（同一「在可见序列上挪位」逻辑只留一处·门禁真跑的就是它）');
  assert.ok(
    /:draggable="canDragThumb\(i\)"/.test(panel) &&
      /@dragstart="onThumbDragStart\(i, \$event\)"/.test(panel) &&
      /@dragover="onThumbDragOver\(i, \$event\)"/.test(panel) &&
      /@drop="onThumbDrop\(i, \$event\)"/.test(panel) &&
      /@dragend="resetThumbDrag"/.test(panel),
    '缩略图要绑 draggable + dragstart/dragover/drop/dragend（拖着缩略图直接调整顺序）',
  );
  assert.ok(
    panel.includes('function canDragThumb') && panel.includes('function onThumbDragStart') &&
      panel.includes('function onThumbDragOver') && panel.includes('function onThumbDrop') && panel.includes('function resetThumbDrag'),
    '要有拖拽五处接线函数（canDragThumb/onThumbDragStart/onThumbDragOver/onThumbDrop/resetThumbDrag）',
  );
  // 只有内容页能拖 / 能当落点：canDragThumb 必须门在「可视化 + canRedesign + pageIdxOfSlide≥0（是内容页）」上（封面/目录/结尾不参与重排）
  const dragFn = panel.slice(panel.indexOf('function canDragThumb'), panel.indexOf('function onThumbDragStart'));
  assert.ok(dragFn.includes("mode.value === 'visual'") && dragFn.includes('canRedesign.value') && dragFn.includes('pageIdxOfSlide('),
    '拖拽只对「可视化 + 自研 PPT + 内容页」开放（封面/目录/结尾拖不起、也不作落点·不误开重排）');
  // 落地走与上移/下移同一条重排链：onThumbDrop 里调 reorderContentPage 再交 applyDeckOp（记 pendingSelectPageIdx→整份重排→精确回选被拖那页）
  const dropFn = panel.slice(panel.indexOf('function onThumbDrop'), panel.indexOf('function resetThumbDrag'));
  assert.ok(dropFn.includes('reorderContentPage(') && dropFn.includes('applyDeckOp('),
    '拖拽落地要走 reorderContentPage + applyDeckOp（与上移/下移同一条「记→消费→落地」重排链·可 Ctrl+Z 撤销）');
  assert.ok(panel.includes('新增一页'), '菜单要有「新增一页」项（补齐整页 CRUD 的「增」）');
  assert.ok(
    panel.includes("moveSlide('up')") && panel.includes("moveSlide('down')"),
    '「上移/下移」动作接线仍在（现由右键菜单 runPageMenu 触发）',
  );
  // 用户 2026-07-12：整页增删移那一排按钮撤掉、改为右击左侧缩略图就地弹出菜单（buildPageMenu 纯函数算菜单内容·门禁真跑）。
  assert.ok(panel.includes("from '../utils/pptPageMenu'") && panel.includes('buildPageMenu('),
    '右键页面菜单必须走纯函数 buildPageMenu（同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(/@contextmenu="openPageMenu\(i, \$event\)"/.test(panel),
    '缩略图要绑 @contextmenu → openPageMenu（右击哪张就对哪张弹菜单）');
  assert.ok(
    panel.includes('function openPageMenu') && panel.includes('function closePageMenu') && panel.includes('function runPageMenu'),
    '要有开/关/执行菜单三个接线处理函数（openPageMenu/closePageMenu/runPageMenu）',
  );
  // 只对自研 PPT 开放：openPageMenu 必须门在「可视化 + canRedesign」上（反解的已有 PPT 右击不弹菜单·保持字节级保真·不误开重排）
  const openFn = panel.slice(panel.indexOf('function openPageMenu'), panel.indexOf('function closePageMenu'));
  assert.ok(openFn.includes("mode.value !== 'visual'") && openFn.includes('!canRedesign.value'),
    '右击弹菜单只在「可视化 + canRedesign（自研 PPT）」时（已有 PPT 右击不弹·不误开重排）');
  // 右击这张是什么角色页（封面/目录/内容/结尾）+ 到顶/到底/独苗禁删靠 pageKind/canMoveUp/canMoveDown/canDelete 灌进 buildPageMenu 决定各项亮灰（别让用户点空）
  assert.ok(
    panel.includes('pageKind:') && panel.includes('canMoveUp:') && panel.includes('canMoveDown:') && panel.includes('canDelete:'),
    '菜单各项亮灰/角色页判定要靠 pageKind/canMoveUp/canMoveDown/canDelete 传进 buildPageMenu（别让用户点空）',
  );
  // 用户 2026-07-12「目录页也可以删除」：右击目录页要能删（delete-toc）、删了从封面/结尾能恢复（restore-toc）——接线与传参都在
  assert.ok(panel.includes('skipToc') && panel.includes("action === 'delete-toc'") && panel.includes("action === 'restore-toc'"),
    '目录页可删（delete-toc 置 skipToc）+ 可从封面恢复（restore-toc）——接线在位（用户 2026-07-12）');
  assert.ok(panel.includes('tocRemoved:'),
    '菜单要知道目录页是否已删（tocRemoved 传进 buildPageMenu·据此在封面/结尾给「恢复目录页」回头路）');
  // 用户 2026-07-12「第一页可以更改三个排版：靠左/居中/靠右」：右击封面给三选（cover-left/center/right）、随重排下发、当前档打勾
  assert.ok(panel.includes('coverAlign') && panel.includes("action === 'cover-left'") && panel.includes("action === 'cover-center'") && panel.includes("action === 'cover-right'"),
    '封面排版三选（cover-left/center/right 改 coverAlign）接线在位（用户 2026-07-12）');
  assert.ok(panel.includes('coverAlign: coverAlign.value'),
    '封面当前排版要传进 buildPageMenu（据此给当前档打勾）+ 随预览/导出/重绘下发（不让排版悄悄回弹）');
  // §5g 不留死代码：旧的「整页重排一排按钮」类名（pe-pageops/pe-pageop）应随改造清干净
  assert.ok(!panel.includes('pe-pageop'), '旧的整页重排按钮类名 pe-pageop/pe-pageops 应已清净（改成右键菜单·不留死代码）');
  // 接回与「换版式」同一条重排链：记 pendingSelectPageIdx + 弹 bigWait 大遮罩
  assert.ok(panel.includes('pendingSelectPageIdx = r.selectPageIdx'), '整页重排要记 pendingSelectPageIdx（重渲后精确回选被操作的那页·视觉不跳页）');
  // 用户 2026-07-12 实测：右击左侧缩略图，菜单反弹到面板右侧正中间、且深底看不清按钮。两处根因＋根治都钉死：
  //   ① 定位跑偏＝面板根 .pe 带 backdrop-filter（和 transform 一样给 position:fixed 子元素另开「包含块」）→ 菜单 left/top 以面板左上角为原点算、被推到面板右侧。
  //      根治＝把菜单整块 Teleport 到 body、躲开该包含块，position:fixed 才相对视口、clampMenuPos(clientX/clientY) 精确落在鼠标点开处（贴右击那张缩略图）。
  assert.ok(/<Teleport to="body">\s*<template v-if="pageMenu\.open">/.test(panel),
    '右键页面菜单必须 Teleport 到 body（躲开 .pe 的 backdrop-filter 包含块·否则 position:fixed 以面板为原点、菜单弹到中间去·用户 2026-07-12 实测）');
  //   ② 看不清＝菜单底色写死深色 rgba(22,26,38,..)，浅色主题下文字 --fg 是深色 → 深底深字糊成一团。根治＝底色用主题变量，和 --fg 配套。
  //      2026-12-24 起各处弹出菜单统一用 --material，它有一点透明，所以按压在纯黑、纯白页面上各算一遍，字都要看得清。
  const pageMenuCss = cssDecls(panel, '.pe-pagemenu'), pageMenuInk = cssDecls(panel, '.pe-pagemenu-item').color;
  assert.ok(pageMenuCss.background === 'var(--material)' && pageMenuInk === 'var(--fg)' && Object.values(readThemes()).every((theme) =>
    ['#000000', '#ffffff'].every((page) => themeContrast(theme, pageMenuInk, pageMenuCss.background, page) >= 7)),
    '页面菜单底色要随主题（--material），菜单字在深浅两种主题、压在黑页白页上都不低于 7:1（写死深色底时浅色主题看不清·用户 2026-07-12）');
  assert.ok(!panel.includes('rgba(22, 26, 38'),
    '页面菜单不得再残留硬编码深色底 rgba(22,26,38,..)（§5g 从根上改·不留旧色）');
  // 用户 2026-07-12「点击演示播放，也可以通过滑动鼠标滑轮来翻页」：放映态补鼠标滚轮翻页，走纯函数 wheelFlipDir（门槛+冷却两道闸·门禁真跑）+ @wheel 接线在位。
  assert.ok(panel.includes("from '../utils/pptPresent'") && panel.includes('wheelFlipDir('),
    '放映滚轮翻页必须走纯函数 wheelFlipDir（门槛+冷却压成顺手节奏·同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(panel.includes('function onPresentWheel') && /@wheel="onPresentWheel"/.test(panel),
    '放映层要绑 @wheel → onPresentWheel（滚轮翻页接线在位·用户 2026-07-12）');
  // 用户续「继续优化」：拖着缩略图重排，页数一多、竖排要滚才能看全时，得能拖到上/下边缘让列表自动滚动（否则拖不到看不见的远处·功能残缺）。
  // 走纯函数 edgeScrollVelocity 定速（门禁真跑）；接线＝dragstart 开 rAF 循环、resetThumbDrag 停、卸载也停（不留悬挂 document 监听）。
  assert.ok(panel.includes("from '../utils/edgeScroll'") && panel.includes('edgeScrollVelocity('),
    '拖拽缩略图的边缘自动滚动必须走纯函数 edgeScrollVelocity（越贴边越快·同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(panel.includes('function startRailAutoScroll') && panel.includes('function stopRailAutoScroll'),
    '边缘自动滚动要有 start/stop 一对（拖起开循环·拖完/卸载停循环）');
  assert.ok(/startRailAutoScroll\(\)/.test(panel) && panel.includes('stopRailAutoScroll(); // 拖拽结束'),
    '接线要在位：dragstart 里 startRailAutoScroll、resetThumbDrag 里 stopRailAutoScroll（拖起即滚·松手即停）');
  assert.ok(panel.includes("addEventListener('dragover', onDocDragMove)") && panel.includes("removeEventListener('dragover', onDocDragMove)"),
    'document 级指针追踪要成对挂/摘（HTML5 拖放里指针停住不再触发子元素 dragover·唯全局追踪＋自持 rAF 能「停在边上也持续滚」且拖离即停·不留悬挂监听）');
});

// —— PPT 演示播放·鼠标滚轮翻页：wheelFlipDir 纯函数真跑（用户 2026-07-12「点击演示播放，也可以通过滑动鼠标滑轮来翻页」）——
//   滚轮事件又密又碎（一记实体滚轮常连发好几个、触控板惯性更是一长串），wheelFlipDir 用「门槛 threshold + 冷却 cooldownMs」两道闸
//   把「往下滚→下一页 / 往上滚→上一页」压成顺手节奏（绝不一记滚穿好几页）。纯函数、把「现在几点/上次几点翻的」当参数传进来、逐条钉死。
test('PPT 演示播放·滚轮翻页：wheelFlipDir 往下→next/往上→prev、门槛滤抖动、冷却封顶速率（绝不一记滚穿好几页）', async () => {
  const { wheelFlipDir } = await import('../../frontend/src/utils/pptPresent.js');
  // 基本方向：门槛过、冷却也过（now 与 lastFlipAt 相隔够久）
  assert.equal(wheelFlipDir(100, 1000, 0), 'next', '向下滚（deltaY>0）→ 下一页');
  assert.equal(wheelFlipDir(-100, 1000, 0), 'prev', '向上滚（deltaY<0）→ 上一页');
  // 门槛：|deltaY| 太小（抖动 / 触控板噪声）不翻
  assert.equal(wheelFlipDir(3, 1000, 0), null, '|deltaY|<门槛(默认4) → 不翻（滤掉抖动）');
  assert.equal(wheelFlipDir(-3, 1000, 0), null, '反向的小抖动同样不翻');
  assert.equal(wheelFlipDir(0, 1000, 0), null, 'deltaY=0 → 不翻');
  assert.equal(wheelFlipDir(Number.NaN, 1000, 0), null, 'deltaY 非有限值 → 不翻（不崩·不乱翻）');
  // 门槛边界：恰好等于门槛就放行（>=门槛即过）
  assert.equal(wheelFlipDir(4, 1000, 0), 'next', '|deltaY|=门槛(4) → 放行（>=门槛即过）');
  // 冷却：距上次翻页不够久（默认 140ms）就不翻——把「猛滚一记连发好几个事件」封顶成一次翻页
  assert.equal(wheelFlipDir(100, 1050, 1000), null, '距上次翻页仅 50ms(<冷却140) → 这记不翻（速率封顶·不滚穿）');
  assert.equal(wheelFlipDir(100, 1139, 1000), null, '距上次 139ms(<140) → 仍不翻（边界·严格小于）');
  assert.equal(wheelFlipDir(100, 1140, 1000), 'next', '距上次 140ms(=冷却) → 可翻（边界·到点即放行）');
  // 自定义门槛 / 冷却也生效（参数可调·调用方按手感传）
  assert.equal(wheelFlipDir(100, 1200, 1000, 300), null, '自定义冷却 300ms：距上次 200ms → 不翻');
  assert.equal(wheelFlipDir(50, 1000, 0, 140, 80), null, '自定义门槛 80：|deltaY|=50 → 不翻');
});

// —— PPT 缩略图拖拽·边缘自动滚动：edgeScrollVelocity 纯函数真跑（用户续「继续优化」）——
//   拖着缩略图顶到列表上/下边缘，列表就该自己往那个方向卷，好把看不见的远处页卷进视野再松手。edgeScrollVelocity 定这一帧滚多少：
//   指针进顶部边缘带→往上滚（负）、进底部带→往下滚（正）、越贴边越快（线性加到封顶）、落中段或滚出容器外→0。逐条钉死方向/坡度/边界/矮容器不交叠。
test('PPT 缩略图拖拽·边缘自动滚动：edgeScrollVelocity 顶部→上滚(负)/底部→下滚(正)/中段与越界→0、越贴边越快、矮容器边缘带不交叠', async () => {
  const { edgeScrollVelocity } = await import('../../frontend/src/utils/edgeScroll.js');
  // 容器视口纵向 [100, 500]（高 400），默认边缘带 48px、封顶 18px/帧。
  const TOP = 100, BOT = 500;
  // 中段：不滚
  assert.equal(edgeScrollVelocity(300, TOP, BOT), 0, '指针在正中段 → 不滚');
  assert.equal(edgeScrollVelocity(200, TOP, BOT), 0, '离两边都够远 → 不滚');
  // 顶部边缘带 [100,148)：往上滚（负），越贴 top 越快
  assert.ok(edgeScrollVelocity(120, TOP, BOT) < 0, '指针进顶部边缘带 → 往上滚（负）');
  assert.equal(edgeScrollVelocity(100, TOP, BOT), -18, '正贴顶沿 → 满速上滚（-18）');
  assert.ok(
    edgeScrollVelocity(105, TOP, BOT) < edgeScrollVelocity(140, TOP, BOT),
    '越贴 top 上滚越快（105 处比 140 处更负）',
  );
  // 底部边缘带 (452,500]：往下滚（正），越贴 bottom 越快
  assert.ok(edgeScrollVelocity(480, TOP, BOT) > 0, '指针进底部边缘带 → 往下滚（正）');
  assert.equal(edgeScrollVelocity(500, TOP, BOT), 18, '正贴底沿 → 满速下滚（+18）');
  assert.ok(
    edgeScrollVelocity(495, TOP, BOT) > edgeScrollVelocity(460, TOP, BOT),
    '越贴 bottom 下滚越快（495 处比 460 处更大）',
  );
  // 刚探进一点也至少 1px（ceil·跟手，不至于「进了带却纹丝不动」）
  assert.equal(edgeScrollVelocity(147.9, TOP, BOT), -1, '刚探进顶部带一点点 → 至少 -1（ceil·跟手）');
  // 边缘带边界：恰在带内沿（top+zone / bottom-zone）不滚（严格小于/大于）
  assert.equal(edgeScrollVelocity(148, TOP, BOT), 0, '恰在顶部带内沿(top+48) → 不滚（严格 < top+zone）');
  assert.equal(edgeScrollVelocity(452, TOP, BOT), 0, '恰在底部带内沿(bottom-48) → 不滚（严格 > bottom-zone）');
  // 越出容器上下沿之外（拖离了这一栏）：不滚，绝不因残留坐标乱滚
  assert.equal(edgeScrollVelocity(80, TOP, BOT), 0, '指针在容器上沿之上 → 不滚（拖离栏外）');
  assert.equal(edgeScrollVelocity(520, TOP, BOT), 0, '指针在容器下沿之下 → 不滚（拖离栏外）');
  // 非法坐标 / 没量出高度：不滚（不崩）
  assert.equal(edgeScrollVelocity(Number.NaN, TOP, BOT), 0, '指针坐标非有限值 → 不滚（不崩）');
  assert.equal(edgeScrollVelocity(300, 200, 200), 0, '容器高度为 0（没量出来）→ 不滚');
  assert.equal(edgeScrollVelocity(300, 500, 100), 0, '上下沿倒挂（高度为负）→ 不滚');
  // 矮容器：边缘带自动收到高度一半，上下带绝不交叠——正中间那点两带都不含 → 不滚
  //   高 40（[0,40]）、默认 zone 48 会收到 20；正中 y=20 落在「顶带 [0,20) 之外、底带 (20,40] 之外」→ 0。
  assert.equal(edgeScrollVelocity(20, 0, 40), 0, '矮容器正中：边缘带收窄不交叠、正中不滚（不因两带重叠乱判方向）');
  assert.ok(edgeScrollVelocity(5, 0, 40) < 0, '矮容器上半 → 仍往上滚（负）');
  assert.ok(edgeScrollVelocity(35, 0, 40) > 0, '矮容器下半 → 仍往下滚（正）');
  // 自定义边缘带 / 封顶也生效
  assert.equal(edgeScrollVelocity(100, TOP, BOT, 48, 30), -30, '自定义封顶 30：正贴顶沿 → -30');
  // 自定义边缘带 100：y=180 落在顶带 [100,200) 内，depth=(200-180)/100=0.2 → -ceil(0.2*18)=-ceil(3.6)=-4（负号在 ceil 之外）。
  assert.equal(edgeScrollVelocity(180, TOP, BOT, 100), -4, '自定义边缘带 100：180 处按新坡度 depth=0.2 → -ceil(3.6)=-4');
});

// —— 琥珀色「提示/回落」注记文字要走语义变量 --text-amber，别再散落硬编码深/亮琥珀（用户 2026-07-12「看不清」续修的同类扫查）——
//   主题里早有一条语义变量 --text-amber：深色主题取亮琥珀 #d99a2b（深底上清晰）、浅色主题取深琥珀 #6f4a0a（浅玻璃上过 AA）。
//   目的就是把「原本各组件硬编码的琥珀提示字」收进一处、两主题各自可读。但两处漏网、各坏一头：
//     · PPT 在线编辑「版式回落如实提示」.pe-layout-note 硬编码深琥珀 #9a6b00——它只在浅底上清楚；到默认深色主题里
//       深字压在半透明琥珀底合成出的暗棕上，实测仅约 2.5:1，那行善意提示在深色主题几乎看不见。
//     · 插件颜色配置「太浅」提醒 .tewarn 硬编码亮琥珀 #d99a2b——深色主题没问题，可搬到浅色玻璃上只有约 1.6:1（主题文件
//       自己都写明这个值在浅玻璃上看不清），浅色主题里这条提醒直接糊没。
//   两处都换成 var(--text-amber)：深色仍是亮琥珀、浅色自动切深琥珀，各自过线（同一逻辑只留一处·一类毛病同类处一起修）。
test('琥珀提示文字·语义变量：PPT 版式回落提示 .pe-layout-note 与插件「颜色太浅」提醒 .tewarn 都走 --text-amber（深色亮琥珀/浅色深琥珀各自可读），不再硬编码 #9a6b00（深色看不清）或 #d99a2b（浅色看不清）（用户 2026-07-12 续修）', () => {
  const peSrc = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const peNote = peSrc.match(/\.pe-layout-note\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(peNote.length > 0, '应能取到 .pe-layout-note 规则块');
  assert.ok(
    /color:\s*var\(--text-amber\)/.test(peNote),
    '.pe-layout-note 文字应走语义变量 var(--text-amber)（深色亮琥珀/浅色深琥珀，两主题各自可读）',
  );
  assert.ok(
    !/#9a6b00/i.test(peNote),
    '.pe-layout-note 不能再硬编码深琥珀 #9a6b00（那值只在浅底上清楚，默认深色主题里仅约 2.5:1 看不清）',
  );

  const plSrc = fs
    .readFileSync(new URL('../../frontend/src/components/PluginsPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const teWarn = plSrc.match(/\.tewarn\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(teWarn.length > 0, '应能取到 .tewarn 规则块');
  assert.ok(
    /color:\s*var\(--text-amber\)/.test(teWarn),
    '.tewarn 文字应走语义变量 var(--text-amber)（浅色主题自动切深琥珀，不再看不清）',
  );
  assert.ok(
    !/#d99a2b/i.test(teWarn),
    '.tewarn 不能再硬编码亮琥珀 #d99a2b（浅色玻璃上仅约 1.6:1 看不清）',
  );
});

// —— PPT 在线编辑·图表单元格「删列/删行」悬停要走全局危险色 --danger，别单独硬编码亮红（用户 2026-07-12「看不清」续修的同类扫查）——
//   全系统"删除/危险"文字统一走语义变量 --danger（深色亮红 #ff7a85 / 浅色深红 #c0281f，各自过 AA），全仓 120+ 处、36 个文件都引用它，
//   PptEditPanel 自己另外 3 处也用的是 --danger。唯独图表编辑里"删列 ×/删行 ×"那个按钮的**悬停态**漏网、硬编码了亮红 #ef4444：
//   深色主题尚可，但搬到浅色玻璃上只有约 3:1（低于正文 4.5:1），且和同文件、全系统其它删除色不是同一个红、不一致。
//   本条把这个悬停态（文字 + 底纹）都改走 var(--danger)：浅色自动切深红过线、深色与全局删除色对齐（同一逻辑只留一处·一类毛病同类处一起修）。
//   注：交付物面板 .del-btn/.cf-yes 那套红是**成体系的本地危险配色**（含"白字实心确认键"，那处白字压在实心 #e5484d 上，
//   若换成较浅的 --danger 反而会让白字对比变差）——那是有意为之、不在本条动它，只收这个真正漏网、改了纯赚的悬停态。
test('PPT 图表·删列删行悬停：危险高亮走全局 var(--danger)（浅色自动深红过 AA、与全系统删除色一致），不再单独硬编码亮红 #ef4444（浅色玻璃上约 3:1 偏淡）（用户 2026-07-12 续修）', () => {
  const src = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // 全文件不应再出现硬编码亮红 #ef4444（它此前只散落在删列/删行悬停这一处）
  assert.ok(
    !/#ef4444/i.test(src),
    'PptEditPanel 不应再硬编码亮红 #ef4444（删列/删行悬停应走全局危险色 var(--danger)，浅色主题才不发淡）',
  );
  // 删列/删行悬停块：文字与底纹都走 var(--danger)
  const hover = src.match(/\.pe-cc-colx:hover[^{]*\{([^}]*)\}/)?.[1] || '';
  assert.ok(hover.length > 0, '应能取到 .pe-cc-colx/.pe-cc-rowx 悬停规则块');
  assert.ok(/color:\s*var\(--danger\)/.test(hover), '删列/删行悬停文字应走 var(--danger)（与全系统删除色一致）');
  assert.ok(
    /color-mix\(in srgb,\s*var\(--danger\)/.test(hover),
    '删列/删行悬停底纹也应基于 var(--danger)（随主题走、与文字同源）',
  );
});

// —— PPT 在线编辑·右键缩略图弹出的「页面菜单」：buildPageMenu / clampMenuPos 纯函数真跑 ——
//   用户 2026-07-12：整页「新增 / 上移 / 下移 / 复制 / 删除」那一排按钮撤掉、改为右击任意缩略图就地弹出菜单。
//   buildPageMenu 按「右击这张页的处境」算菜单该列哪几项、每项亮不亮、删除标红、配什么快捷键提示、要不要底部灰字说明；
//   clampMenuPos 把菜单夹进可视窗口内（靠右 / 靠下点开不探出屏幕）。都是纯函数、逐条钉死。
test('PPT 在线编辑·右键页面菜单：buildPageMenu 按处境列项/亮灰/标红/配快捷键、目录页可删、封面可恢复目录、非自研 PPT 不弹；clampMenuPos 把菜单夹进屏内', async () => {
  const { buildPageMenu, clampMenuPos } = await import('../../frontend/src/utils/pptPageMenu.js');

  // ① 非自研 PPT（反解的已有 PPT·canRedesign=false）：压根不弹菜单（空 items·空 note）
  const none = buildPageMenu({ canRedesign: false, pageKind: 'content', canMoveUp: true, canMoveDown: true, canDelete: true, tocRemoved: false, coverAlign: 'auto' });
  assert.deepEqual(none.items, [], '非自研 PPT：无整页增删能力·菜单空（组件据此不弹）');
  assert.equal(none.note, '', '非自研 PPT：连底部说明也不给');

  // ② 自研 + 内容页（中间一页·上下都能移·可删）：五项齐全、顺序对、动作键对、删除标红、快捷键提示对
  const mid = buildPageMenu({ canRedesign: true, pageKind: 'content', canMoveUp: true, canMoveDown: true, canDelete: true, tocRemoved: false, coverAlign: 'auto' });
  assert.deepEqual(mid.items.map((i) => i.action), ['add', 'up', 'down', 'duplicate', 'delete'], '内容页：新增/上移/下移/复制/删除五项按序');
  assert.deepEqual(mid.items.map((i) => i.label), ['新增一页', '上移', '下移', '复制此页', '删除此页'], '五项文字都是人话');
  assert.equal(mid.note, '', '内容页：不需要底部说明');
  assert.ok(mid.items.every((i) => i.enabled), '中间内容页：五项全可点');
  const del = mid.items.find((i) => i.action === 'delete');
  assert.ok(del && del.danger === true, '「删除此页」标红（danger）——有破坏性、但可撤销故只悬停亮红');
  const addItem = mid.items.find((i) => i.action === 'add');
  assert.ok(addItem && !addItem.danger && !addItem.kbd, '「新增一页」不标红、无快捷键提示（不硬造）');
  // 快捷键提示随项显示（让用户发现键盘也能移页/复制）
  assert.equal(mid.items.find((i) => i.action === 'up')?.kbd, 'Alt+↑', '「上移」配 Alt+↑ 提示');
  assert.equal(mid.items.find((i) => i.action === 'down')?.kbd, 'Alt+↓', '「下移」配 Alt+↓ 提示');
  assert.equal(mid.items.find((i) => i.action === 'duplicate')?.kbd, 'Ctrl+D', '「复制此页」配 Ctrl+D 提示');

  // ③ 内容页在首位（canMoveUp=false）：「上移」在但置灰（别让用户点空·也别隐藏得让人以为没这功能）
  const first = buildPageMenu({ canRedesign: true, pageKind: 'content', canMoveUp: false, canMoveDown: true, canDelete: true, tocRemoved: false, coverAlign: 'auto' });
  const upFirst = first.items.find((i) => i.action === 'up');
  assert.ok(upFirst && upFirst.enabled === false, '首位内容页：「上移」项在、但置灰');
  assert.equal(first.items.find((i) => i.action === 'down')?.enabled, true, '首位内容页：「下移」仍可点');

  // ④ 独苗内容页（canDelete=false）：「删除此页」在、但置灰、仍标红（别删成 0 张内容页）；复制不受独苗限制
  const solo = buildPageMenu({ canRedesign: true, pageKind: 'content', canMoveUp: false, canMoveDown: false, canDelete: false, tocRemoved: false, coverAlign: 'auto' });
  const delSolo = solo.items.find((i) => i.action === 'delete');
  assert.ok(delSolo && delSolo.enabled === false && delSolo.danger === true, '独苗内容页：「删除此页」项在、置灰、仍标红');
  assert.equal(solo.items.find((i) => i.action === 'duplicate')?.enabled, true, '独苗内容页：「复制此页」仍可点（内容页恒可复制）');

  // ⑤ 用户 2026-07-12「第一页可以更改三个排版」：右击封面页 → 给「新增一页 + 封面靠左 / 居中 / 靠右」三选；目录没删故不给「恢复目录页」
  const cover = buildPageMenu({ canRedesign: true, pageKind: 'cover', canMoveUp: false, canMoveDown: false, canDelete: false, tocRemoved: false, coverAlign: 'auto' });
  assert.deepEqual(cover.items.map((i) => i.action), ['add', 'cover-left', 'cover-center', 'cover-right'], '封面页（目录还在）：给「新增一页 + 封面靠左/居中/靠右」三选（封面/目录/结尾由系统自动排）');
  assert.deepEqual(cover.items.map((i) => i.label), ['新增一页', '封面靠左', '封面居中', '封面靠右'], '封面排版三选文字都是人话');
  assert.equal(cover.items[0].enabled, true, '封面页：「新增一页」恒可点（选着封面也能加页）');
  assert.ok(cover.items.slice(1).every((i) => i.enabled), '封面排版三选：三档恒可点');
  assert.ok(cover.items.slice(1).every((i) => !i.active), 'coverAlign=auto（还没手选·引擎按背景重心自动判断）：三档都不打勾');
  assert.ok(cover.note.includes('内容页'), '封面页：底部灰字点明「选中内容页才有其余动作」');

  // ⑥ 用户 2026-07-12「目录页也可以删除」：右击目录页 → 给「新增一页 + 删除目录页」，删除标红、底部灰字点明可从封面恢复
  const toc = buildPageMenu({ canRedesign: true, pageKind: 'toc', canMoveUp: false, canMoveDown: false, canDelete: false, tocRemoved: false, coverAlign: 'auto' });
  assert.deepEqual(toc.items.map((i) => i.action), ['add', 'delete-toc'], '目录页：给「新增一页 + 删除目录页」两项');
  const delToc = toc.items.find((i) => i.action === 'delete-toc');
  assert.ok(delToc && delToc.label === '删除目录页' && delToc.enabled === true && delToc.danger === true, '「删除目录页」文字对、可点、标红');
  assert.ok(toc.note.includes('恢复目录页'), '目录页：底部灰字点明删了可右击封面「恢复目录页」（不留死路）');

  // ⑦ 目录页已删（tocRemoved=true）时右击封面：三选之后再多给一条「恢复目录页」回头路；结尾页不带三选、也给恢复
  const coverAfterDel = buildPageMenu({ canRedesign: true, pageKind: 'cover', canMoveUp: false, canMoveDown: false, canDelete: false, tocRemoved: true, coverAlign: 'auto' });
  assert.deepEqual(coverAfterDel.items.map((i) => i.action), ['add', 'cover-left', 'cover-center', 'cover-right', 'restore-toc'], '目录已删·封面页：给「新增一页 + 封面三选 + 恢复目录页」');
  const restore = coverAfterDel.items.find((i) => i.action === 'restore-toc');
  assert.ok(restore && restore.label === '恢复目录页' && restore.enabled === true && !restore.danger, '「恢复目录页」文字对、可点、不标红（是找回不是破坏）');
  const closingAfterDel = buildPageMenu({ canRedesign: true, pageKind: 'closing', canMoveUp: false, canMoveDown: false, canDelete: false, tocRemoved: true, coverAlign: 'auto' });
  assert.ok(closingAfterDel.items.some((i) => i.action === 'restore-toc'), '目录已删·结尾页也给「恢复目录页」回头路');
  assert.ok(!closingAfterDel.items.some((i) => String(i.action).startsWith('cover-')), '结尾页不给封面排版三选（只有封面页才有·别在结尾页乱冒排版项）');

  // ⑧ 封面已显式选了某档（coverAlign='left'）：只有「封面靠左」打勾（active），另两档不打勾——让用户一眼看清现在是哪种排版
  const coverLeft = buildPageMenu({ canRedesign: true, pageKind: 'cover', canMoveUp: false, canMoveDown: false, canDelete: false, tocRemoved: false, coverAlign: 'left' });
  assert.equal(coverLeft.items.find((i) => i.action === 'cover-left')?.active, true, 'coverAlign=left：「封面靠左」打勾（active）');
  assert.ok(coverLeft.items.filter((i) => i.action === 'cover-center' || i.action === 'cover-right').every((i) => !i.active), 'coverAlign=left：居中/靠右两档不打勾');
  const coverRight = buildPageMenu({ canRedesign: true, pageKind: 'cover', canMoveUp: false, canMoveDown: false, canDelete: false, tocRemoved: false, coverAlign: 'right' });
  assert.equal(coverRight.items.find((i) => i.action === 'cover-right')?.active, true, 'coverAlign=right：「封面靠右」打勾（active）');

  // ⑨ 恒返回各自的新数组、绝不共享引用（组件按 computed 重算·不留副作用）
  const a = buildPageMenu({ canRedesign: true, pageKind: 'content', canMoveUp: true, canMoveDown: true, canDelete: true, tocRemoved: false, coverAlign: 'auto' });
  const b = buildPageMenu({ canRedesign: true, pageKind: 'content', canMoveUp: true, canMoveDown: true, canDelete: true, tocRemoved: false, coverAlign: 'auto' });
  assert.notStrictEqual(a.items, b.items, '两次调用返回各自的新数组（不共享引用）');

  // ⑩ clampMenuPos：菜单完全在屏内时原样返回；靠右 / 靠下点开时夹回、不探出屏幕（留 margin）
  assert.deepEqual(clampMenuPos(100, 200, 210, 300, 1280, 800), { x: 100, y: 200 }, '在屏内：位置原样返回');
  assert.deepEqual(clampMenuPos(1200, 100, 210, 300, 1280, 800), { x: 1062, y: 100 }, '靠右点开：x 夹到 1280-210-8=1062（右缘不探出屏）');
  assert.deepEqual(clampMenuPos(100, 780, 210, 300, 1280, 800), { x: 100, y: 492 }, '靠下点开：y 夹到 800-300-8=492（下缘不探出屏）');
  assert.deepEqual(clampMenuPos(-50, -50, 210, 300, 1280, 800), { x: 8, y: 8 }, '负坐标（点到屏外左上）：夹回左上 margin=8');
  assert.deepEqual(clampMenuPos(500, 500, 400, 600, 300, 200), { x: 8, y: 8 }, '窗口比菜单还小：左上角顶到 margin·头部至少可点');
  assert.deepEqual(clampMenuPos(1200, 100, 210, 300, 1280, 800, 20), { x: 1050, y: 100 }, '自定义 margin=20：x 夹到 1280-210-20=1050');
});

// —— PPT 在线编辑·编辑态键盘翻页（补齐「缩略图只能鼠标点选」，放映态早有方向键、编辑态没有）——
//   utils/pptEditorNav 给编辑器补上「方向键 / PageUp·PageDown / Home·End 走幻灯片」。**头号铁律：正在改文字时绝不抢方向键**
//   （光标在 contenteditable / 输入框里，方向键要留给挪光标）——isEditableTarget 命中就早退。两支纯函数逐条钉死：
//     ① isEditableTarget：input/textarea/select 与 contenteditable(含裸属性/true/plaintext-only) 判可编辑；false/inherit/无 判否；
//        点在内部子元素/文本节点上要**向上逐层找**命中真正开着 contenteditable 的祖先；深链不死循环。
//     ② navIntentOf：键名→翻页意图（认不得的键返回 null·调用方不接管）。③ nextSlideIndex：到顶再上/到底再下停在原地、越界夹住、无页返回 -1。
//     ④ isUndoKey：Ctrl+Z（Win）/⌘+Z（Mac）判撤销，**必须排除 Shift/Alt**（Ctrl+Shift+Z＝重做·本编辑器没有重做·绝不能当撤销）。
//     ⑤ isSaveKey：Ctrl+S/⌘+S 判另存为，同样排除 Shift/Alt；与撤销不同——保存**改文字时也照存**（文本框没有原生保存）。
//   末尾源码门禁：面板真导入并接线、@keydown 挂在根 aside（非全局 window）、放映/编辑文字时不接管翻页、认领了才 preventDefault；
//   撤销键同守铁律——改文字时早退（留给浏览器原生文本撤销）、与「返回上一步」按钮同一道 canUndo 门；保存键则改文字也接管、与「另存为」按钮同一道 busy/loading 门。
test('PPT 在线编辑·编辑态键盘翻页＋撤销＋重做＋保存＋Alt 移页＋Ctrl/⌘+D 复制页：isEditableTarget/navIntentOf/nextSlideIndex/isUndoKey/isRedoKey/isSaveKey/movePageIntentOf/isDuplicateKey 纯函数真跑 + 面板接线在位（改文字时绝不抢方向键与 Ctrl/⌘+Z·Ctrl/⌘+S 照存·Alt+↑/↓ 移页只在页面动作可用时·Ctrl/⌘+D 复制此页·到顶到底停住·各修饰键组合不误判）', async () => {
  const { isEditableTarget, navIntentOf, nextSlideIndex, isUndoKey, isSaveKey, isRedoKey, movePageIntentOf, isDuplicateKey } = await import('../../frontend/src/utils/pptEditorNav.js');

  // 造轻量假节点（纯属性 duck-typing，不依赖真 DOM）：{nodeType,tagName,getAttribute(contenteditable),parentNode}
  const elx = (tag: string, ce: string | null = null, parent: unknown = null) => ({
    nodeType: 1,
    tagName: tag,
    getAttribute: (k: string) => (k === 'contenteditable' ? ce : null),
    parentNode: parent,
  });

  // ① isEditableTarget：表单控件 + contenteditable 各态
  assert.equal(isEditableTarget(null), false, 'null → 非可编辑（没焦点·随便翻页）');
  assert.equal(isEditableTarget(elx('DIV')), false, '普通 DIV → 非可编辑');
  assert.equal(isEditableTarget(elx('INPUT')), true, 'input → 可编辑（方向键留给光标）');
  assert.equal(isEditableTarget(elx('TEXTAREA')), true, 'textarea → 可编辑');
  assert.equal(isEditableTarget(elx('SELECT')), true, 'select → 可编辑（方向键改选项）');
  assert.equal(isEditableTarget(elx('DIV', 'true')), true, 'contenteditable="true" → 可编辑');
  assert.equal(isEditableTarget(elx('DIV', '')), true, '裸 contenteditable（属性值为""）→ 可编辑');
  assert.equal(isEditableTarget(elx('DIV', 'plaintext-only')), true, 'contenteditable="plaintext-only" → 可编辑');
  assert.equal(isEditableTarget(elx('DIV', 'false')), false, 'contenteditable="false" → 非可编辑（显式关掉）');
  assert.equal(isEditableTarget(elx('DIV', 'inherit')), false, 'contenteditable="inherit" 且无祖先开 → 非可编辑');
  // 向上逐层找：点在 contenteditable 里的内联子元素 / 文本节点上，也要判可编辑
  const editableBox = elx('DIV', 'true', null);
  assert.equal(isEditableTarget(elx('SPAN', null, editableBox)), true, '点在 contenteditable 内部 span 上 → 向上找到祖先·判可编辑');
  assert.equal(isEditableTarget({ nodeType: 3, parentNode: editableBox }), true, '点在 contenteditable 内部文本节点上 → 向上找到祖先·判可编辑');
  // 祖先链里有一层非编辑、更上层才开 contenteditable：仍要一路找上去命中
  const deepChild = elx('SPAN', null, elx('B', null, editableBox));
  assert.equal(isEditableTarget(deepChild), true, '跨多层非编辑祖先·仍向上命中真正开 contenteditable 的那层');
  // 深链不死循环（一长串普通 div、顶不到编辑元素）→ 稳稳返回 false、不挂起
  let chain: unknown = null;
  for (let i = 0; i < 500; i++) chain = elx('DIV', null, chain);
  assert.equal(isEditableTarget(chain), false, '超深普通节点链 → false 且不死循环（有跳数上限）');

  // ② navIntentOf：键名→意图
  for (const k of ['ArrowUp', 'ArrowLeft', 'PageUp']) assert.equal(navIntentOf(k), 'prev', `${k} → 上一张`);
  for (const k of ['ArrowDown', 'ArrowRight', 'PageDown']) assert.equal(navIntentOf(k), 'next', `${k} → 下一张`);
  assert.equal(navIntentOf('Home'), 'first', 'Home → 首张');
  assert.equal(navIntentOf('End'), 'last', 'End → 末张');
  for (const k of ['a', 'Enter', ' ', 'Escape', 'Tab']) assert.equal(navIntentOf(k), null, `${k} → 不接管（返回 null）`);

  // ③ nextSlideIndex：夹边 + 到顶/到底停住 + 无页 -1
  assert.equal(nextSlideIndex(2, 5, 'prev'), 1, '中间上一张');
  assert.equal(nextSlideIndex(0, 5, 'prev'), 0, '到顶再上 → 停在 0');
  assert.equal(nextSlideIndex(2, 5, 'next'), 3, '中间下一张');
  assert.equal(nextSlideIndex(4, 5, 'next'), 4, '到底再下 → 停在末张');
  assert.equal(nextSlideIndex(2, 5, 'first'), 0, 'Home → 0');
  assert.equal(nextSlideIndex(2, 5, 'last'), 4, 'End → 末张');
  assert.equal(nextSlideIndex(2, 0, 'next'), -1, '没有页 → -1');
  assert.equal(nextSlideIndex(99, 5, 'next'), 4, 'cur 越上界 → 先夹进范围再算（末张再下·停末张）');
  assert.equal(nextSlideIndex(-3, 5, 'prev'), 0, 'cur 越下界 → 先夹到 0 再算（首张再上·停 0）');
  assert.equal(nextSlideIndex(2, 5, null), 2, 'null 意图 → 原样返回夹好的 cur（不动）');

  // ④ isUndoKey：Ctrl/⌘+Z 判撤销，排除 Shift（重做）/Alt；无修饰、别的键都不是
  assert.equal(isUndoKey({ key: 'z', ctrlKey: true }), true, 'Ctrl+Z → 撤销（Windows）');
  assert.equal(isUndoKey({ key: 'z', metaKey: true }), true, '⌘+Z → 撤销（Mac）');
  assert.equal(isUndoKey({ key: 'Z', ctrlKey: true }), true, '大写 Z（有些布局）也算 → 撤销');
  assert.equal(isUndoKey({ key: 'z', ctrlKey: true, shiftKey: true }), false, 'Ctrl+Shift+Z＝重做 → 绝不当撤销（没有重做·当了会二次撤销）');
  assert.equal(isUndoKey({ key: 'z', metaKey: true, shiftKey: true }), false, '⌘+Shift+Z＝重做 → 绝不当撤销');
  assert.equal(isUndoKey({ key: 'z', ctrlKey: true, altKey: true }), false, 'Ctrl+Alt+Z → 不是撤销');
  assert.equal(isUndoKey({ key: 'z' }), false, '光按 z（没修饰键）→ 不是撤销（打字用）');
  assert.equal(isUndoKey({ key: 'y', ctrlKey: true }), false, 'Ctrl+Y（Win 重做）→ 不当撤销（没有重做）');
  assert.equal(isUndoKey({ key: 'a', ctrlKey: true }), false, 'Ctrl+A（全选）→ 不是撤销');
  assert.equal(isUndoKey(null), false, 'null → 不是撤销（防御空事件）');

  // ⑤ isSaveKey：Ctrl/⌘+S 判另存为，排除 Shift（浏览器另存网页）/Alt
  assert.equal(isSaveKey({ key: 's', ctrlKey: true }), true, 'Ctrl+S → 另存为（Windows）');
  assert.equal(isSaveKey({ key: 's', metaKey: true }), true, '⌘+S → 另存为（Mac）');
  assert.equal(isSaveKey({ key: 'S', ctrlKey: true }), true, '大写 S 也算 → 另存为');
  assert.equal(isSaveKey({ key: 's', ctrlKey: true, shiftKey: true }), false, 'Ctrl+Shift+S＝浏览器另存网页 → 不是我们的保存');
  assert.equal(isSaveKey({ key: 's', ctrlKey: true, altKey: true }), false, 'Ctrl+Alt+S → 不是保存');
  assert.equal(isSaveKey({ key: 's' }), false, '光按 s（没修饰键）→ 不是保存（打字用）');
  assert.equal(isSaveKey({ key: 'z', ctrlKey: true }), false, 'Ctrl+Z → 是撤销不是保存');
  assert.equal(isSaveKey(null), false, 'null → 不是保存（防御空事件）');
  // 撤销键与保存键互不误判（两条快捷键各管各）
  assert.equal(isUndoKey({ key: 's', ctrlKey: true }), false, 'Ctrl+S → 不是撤销');

  // ⑤′ isRedoKey：重做认两套——Ctrl/⌘+Shift+Z（通用/Mac）与 Ctrl/⌘+Y（Windows）；排除 Alt；与撤销严格互斥
  assert.equal(isRedoKey({ key: 'z', ctrlKey: true, shiftKey: true }), true, 'Ctrl+Shift+Z → 重做（通用）');
  assert.equal(isRedoKey({ key: 'z', metaKey: true, shiftKey: true }), true, '⌘+Shift+Z → 重做（Mac）');
  assert.equal(isRedoKey({ key: 'Z', ctrlKey: true, shiftKey: true }), true, '大写 Z + Ctrl+Shift → 重做');
  assert.equal(isRedoKey({ key: 'y', ctrlKey: true }), true, 'Ctrl+Y → 重做（Windows 习惯·不带 Shift）');
  assert.equal(isRedoKey({ key: 'Y', metaKey: true }), true, '⌘+Y → 重做（大写也认）');
  assert.equal(isRedoKey({ key: 'z', ctrlKey: true }), false, 'Ctrl+Z（不带 Shift）→ 是撤销不是重做（两者互斥）');
  assert.equal(isRedoKey({ key: 'y', ctrlKey: true, shiftKey: true }), false, 'Ctrl+Shift+Y → 不认（Y 变体不带 Shift）');
  assert.equal(isRedoKey({ key: 'z', ctrlKey: true, shiftKey: true, altKey: true }), false, 'Ctrl+Alt+Shift+Z → 带 Alt 不是重做');
  assert.equal(isRedoKey({ key: 'y', ctrlKey: true, altKey: true }), false, 'Ctrl+Alt+Y → 带 Alt 不是重做');
  assert.equal(isRedoKey({ key: 'z', shiftKey: true }), false, '光按 Shift+Z（没 Ctrl/⌘）→ 不是重做（打字用）');
  assert.equal(isRedoKey({ key: 'y' }), false, '光按 y → 不是重做');
  assert.equal(isRedoKey(null), false, 'null → 不是重做（防御空事件）');
  // 撤销与重做严格互斥：同一次按键绝不两处都接管
  assert.equal(isUndoKey({ key: 'z', ctrlKey: true, shiftKey: true }), false, 'Ctrl+Shift+Z → 不是撤销（归重做·否则二次撤销）');
  assert.equal(isRedoKey({ key: 's', ctrlKey: true }), false, 'Ctrl+S → 不是重做（是保存）');

  // ⑥ movePageIntentOf：Alt+↑/↓＝上移/下移，**只按 Alt**（夹 Ctrl/⌘/Shift 都作废）；别的键/无 Alt 都 null
  assert.equal(movePageIntentOf({ key: 'ArrowUp', altKey: true }), 'up', 'Alt+↑ → 上移一位');
  assert.equal(movePageIntentOf({ key: 'ArrowDown', altKey: true }), 'down', 'Alt+↓ → 下移一位');
  assert.equal(movePageIntentOf({ key: 'ArrowUp' }), null, '光按 ↑（没 Alt）→ 不是移页（那是翻页·各管各）');
  assert.equal(movePageIntentOf({ key: 'ArrowDown' }), null, '光按 ↓（没 Alt）→ 不是移页');
  assert.equal(movePageIntentOf({ key: 'ArrowUp', altKey: true, ctrlKey: true }), null, 'Ctrl+Alt+↑ → 另有含义·不移页');
  assert.equal(movePageIntentOf({ key: 'ArrowDown', altKey: true, metaKey: true }), null, '⌘+Alt+↓ → 另有含义·不移页');
  assert.equal(movePageIntentOf({ key: 'ArrowUp', altKey: true, shiftKey: true }), null, 'Alt+Shift+↑ → 另有含义·不移页');
  assert.equal(movePageIntentOf({ key: 'ArrowLeft', altKey: true }), null, 'Alt+←（浏览器后退）→ 不移页（只认上下·左右不碰系统键）');
  assert.equal(movePageIntentOf({ key: 'ArrowRight', altKey: true }), null, 'Alt+→（浏览器前进）→ 不移页');
  assert.equal(movePageIntentOf({ key: 'a', altKey: true }), null, 'Alt+其它键 → 不移页');
  assert.equal(movePageIntentOf(null), null, 'null → 不移页（防御空事件）');
  // 移页键与翻页/撤销/保存互不串台：Alt+↑ 不该被 isUndoKey/isSaveKey 当成什么
  assert.equal(isUndoKey({ key: 'ArrowUp', altKey: true }), false, 'Alt+↑ → 不是撤销');
  assert.equal(isSaveKey({ key: 'ArrowUp', altKey: true }), false, 'Alt+↑ → 不是保存');

  // ⑦ isDuplicateKey：Ctrl+D/⌘+D＝复制此页，排除 Shift/Alt；与 isSaveKey 同族——「认得出」不挑在不在改文字（是否真复制由面板按上下文决定）
  assert.equal(isDuplicateKey({ key: 'd', ctrlKey: true }), true, 'Ctrl+D → 复制此页（Windows）');
  assert.equal(isDuplicateKey({ key: 'd', metaKey: true }), true, '⌘+D → 复制此页（Mac）');
  assert.equal(isDuplicateKey({ key: 'D', ctrlKey: true }), true, '大写 D（按住 Shift 打字锁另说·这里只归一大小写）也认');
  assert.equal(isDuplicateKey({ key: 'd', ctrlKey: true, shiftKey: true }), false, 'Ctrl+Shift+D → 排除 Shift（另有意思·不是复制）');
  assert.equal(isDuplicateKey({ key: 'd', ctrlKey: true, altKey: true }), false, 'Ctrl+Alt+D → 排除 Alt（另有意思·不是复制）');
  assert.equal(isDuplicateKey({ key: 'd' }), false, '光按 d（没 Ctrl/⌘）→ 不是复制（打字用）');
  assert.equal(isDuplicateKey({ key: 's', ctrlKey: true }), false, 'Ctrl+S → 不是复制（是保存）');
  assert.equal(isDuplicateKey(null), false, 'null → 不是复制（防御空事件）');
  // 复制键与撤销/重做/保存/移页互不串台：Ctrl+D 不该被别的判定当成什么，别的组合键也不该被当成复制
  assert.equal(isUndoKey({ key: 'd', ctrlKey: true }), false, 'Ctrl+D → 不是撤销');
  assert.equal(isRedoKey({ key: 'd', ctrlKey: true }), false, 'Ctrl+D → 不是重做');
  assert.equal(isSaveKey({ key: 'd', ctrlKey: true }), false, 'Ctrl+D → 不是保存');
  assert.equal(isDuplicateKey({ key: 'z', ctrlKey: true }), false, 'Ctrl+Z → 不是复制（是撤销）');

  // ⑧ 源码门禁：面板真导入这套工具、真接线键盘翻页与撤销/重做/保存/移页/复制、且守住「改文字时不抢键」这条铁律
  const panel = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(panel.includes("from '../utils/pptEditorNav'"), '键盘翻页必须走 utils/pptEditorNav（同一逻辑只留一处·门禁真跑的就是它）');
  assert.ok(
    panel.includes('isEditableTarget') &&
      panel.includes('navIntentOf') &&
      panel.includes('nextSlideIndex') &&
      panel.includes('isUndoKey') &&
      panel.includes('isSaveKey') &&
      panel.includes('isRedoKey') &&
      panel.includes('movePageIntentOf') &&
      panel.includes('isDuplicateKey'),
    '八支纯函数（三支翻页 + isUndoKey 撤销 + isRedoKey 重做 + isSaveKey 保存 + movePageIntentOf 移页 + isDuplicateKey 复制）都要接进面板',
  );
  assert.ok(panel.includes('function onEditorKey'), '要有编辑态键盘处理函数 onEditorKey');
  assert.ok(/@keydown="onEditorKey"/.test(panel), '@keydown 要挂在面板根 <aside> 上（非全局 window·只接本面板内冒泡的键）');
  // 头号铁律在代码里钉死：改文字时早退、放映态不接管、认领了才 preventDefault（精确切出 onEditorKey 函数体，别误命中别处的同名调用）。
  // onEditorKey 之后紧跟着的就是 onMounted(...)——用它当右边界精确圈住函数体。**自检边界没找到就红**：
  // 边界串一旦被改名（历史坑：曾写死 'onMounted(fetchSource)'，函数改成箭头体后这串没了→indexOf 返回 -1→slice 到 -1＝几乎整份文件、
  // 下面的 includes 断言会误命中后文而「假绿」）。这里先确认右边界真的在 onEditorKey 之后，才敢据此切片。
  const keyFnStart = panel.indexOf('function onEditorKey');
  const keyFnEnd = panel.indexOf('onMounted(', keyFnStart);
  assert.ok(keyFnStart >= 0 && keyFnEnd > keyFnStart, 'onEditorKey 函数体的右边界（其后的 onMounted）必须找得到——否则切片会滑到文件末尾、断言假绿（历史坑·边界串改名即失效）');
  const keyFn = panel.slice(keyFnStart, keyFnEnd);
  assert.ok(!keyFn.includes('onMounted('), '切出的 keyFn 必须止于 onMounted 之前（证明右边界真的切住了·没有滑过头把后文也圈进来）');
  assert.ok(/isEditableTarget\(ev\.target\)\)\s*return/.test(keyFn), '正在改文字（isEditableTarget 命中）必须早退——绝不抢方向键（头号铁律）');
  assert.ok(keyFn.includes('present.value') && keyFn.includes('return'), '放映态下编辑器键盘翻页不接管（放映有自己的键位）');
  assert.ok(keyFn.includes('ev.preventDefault()'), '认领了这次按键才 preventDefault（不认的键 return、留给浏览器）');
  assert.ok(keyFn.includes('selectSlide('), '翻页最终落到 selectSlide（与鼠标点选走同一条选页路径）');
  // 撤销 Ctrl/⌘+Z 也接线在位、且同守「改文字时不抢键」＋「与按钮同一道 canUndo 门」两条：
  assert.ok(keyFn.includes('isUndoKey(ev)'), '要在编辑态键盘处理里判定 Ctrl/⌘+Z（isUndoKey）');
  // isUndoKey 分支必须先判 isEditableTarget 再动（正改文字时留给浏览器原生文本撤销、绝不抢）——切出 isUndoKey 到它那段 return 之间的片段验
  const undoBranch = keyFn.slice(keyFn.indexOf('isUndoKey(ev)'));
  assert.ok(/isUndoKey\(ev\)[\s\S]*?isEditableTarget\(ev\.target\)\)\s*return/.test(undoBranch), '撤销键必须在「改文字时早退」之后才生效——正改文字时留给原生文本撤销（铁律）');
  assert.ok(/isUndoKey\(ev\)[\s\S]*?canUndo\.value[\s\S]*?undo\(\)/.test(undoBranch), '撤销要走 canUndo 这道门再调 undo()（空栈/正忙 busy 都不动·与「返回上一步」按钮同门）');
  // 重做 Ctrl+Y / Ctrl/⌘+Shift+Z 接线在位、且同守「改文字时不抢键」＋「与『重做』按钮同一道 canRedo 门」两条（撤销的对称件）：
  assert.ok(keyFn.includes('isRedoKey(ev)'), '要在编辑态键盘处理里判定重做（isRedoKey）');
  const redoBranch = keyFn.slice(keyFn.indexOf('isRedoKey(ev)'));
  assert.ok(/isRedoKey\(ev\)[\s\S]*?isEditableTarget\(ev\.target\)\)\s*return/.test(redoBranch), '重做键必须在「改文字时早退」之后才生效——正改文字时留给原生文本重做（与撤销同一道铁律）');
  assert.ok(/isRedoKey\(ev\)[\s\S]*?canRedo\.value[\s\S]*?redo\(\)/.test(redoBranch), '重做要走 canRedo 这道门再调 redo()（空栈/正忙都不动·与「重做」按钮同门）');
  // 保存 Ctrl/⌘+S 接线在位、且守两条：认领掉浏览器保存对话框（preventDefault）+ 与「另存为」按钮同一道 busy 门再 saveEdit()；
  assert.ok(keyFn.includes('isSaveKey(ev)'), '要在编辑态键盘处理里判定 Ctrl/⌘+S（isSaveKey）');
  const saveBranch = keyFn.slice(keyFn.indexOf('isSaveKey(ev)'));
  assert.ok(/isSaveKey\(ev\)[\s\S]*?ev\.preventDefault\(\)/.test(saveBranch), '保存键必须 preventDefault（认领掉浏览器「保存网页」对话框）');
  assert.ok(/isSaveKey\(ev\)[\s\S]*?busy\.value[\s\S]*?saveEdit\(\)/.test(saveBranch), '保存要走 busy/loading 这道门再调 saveEdit()（与「另存为」按钮同门·正忙不重复触发）');
  // onEditorKey 早退于「带修饰键」——两条组合键（isUndoKey/isSaveKey）都必须排在它之前，否则 Ctrl/⌘+Z、Ctrl/⌘+S 会被这道早退先拦掉、永远触发不了（回归高危点）
  assert.ok(keyFn.indexOf('isUndoKey(ev)') < keyFn.indexOf('ev.altKey'), 'isUndoKey 判定必须先于「带修饰键就早退」（否则 Ctrl/⌘+Z 被提前拦掉·撤销失效）');
  assert.ok(keyFn.indexOf('isRedoKey(ev)') < keyFn.indexOf('ev.altKey'), 'isRedoKey 判定必须先于「带修饰键就早退」（否则 Ctrl+Y / Ctrl/⌘+Shift+Z 被提前拦掉·重做失效）');
  assert.ok(keyFn.indexOf('isSaveKey(ev)') < keyFn.indexOf('ev.altKey'), 'isSaveKey 判定必须先于「带修饰键就早退」（否则 Ctrl/⌘+S 被提前拦掉·保存失效）');
  // 整页移动 Alt+↑/↓ 接线在位、且守三条：①同一副「页面动作可用」条件（可视化 + 自研 canRedesign·按钮没露出键盘也不偷偷移）
  // ②正改文字时早退不抢 ③走「上移/下移」按钮同一条 moveSlide（内部兜到顶/到底/非内容页/记撤销）。且必须先于「带修饰键就早退」（它要 Alt）。
  assert.ok(keyFn.includes('movePageIntentOf(ev)'), '要在编辑态键盘处理里判定 Alt+↑/↓（movePageIntentOf）');
  const moveBranch = keyFn.slice(keyFn.indexOf('movePageIntentOf(ev)'));
  assert.ok(moveBranch.includes("mode.value === 'visual'") && moveBranch.includes('canRedesign.value'), 'Alt 移页只在「页面」动作可用时接管（可视化 + 自研 PPT·与按钮同一副可用条件·按钮没露出键盘也绝不偷偷移页）');
  assert.ok(/isEditableTarget\(ev\.target\)\)\s*return[\s\S]*?moveSlide\(/.test(moveBranch), 'Alt 移页必须先判「改文字时早退」再动——正改文字时把 Alt+方向键留给文本上下文（铁律）');
  assert.ok(/moveSlide\(\s*moveIntent\s*\)/.test(moveBranch), 'Alt 移页最终落到 moveSlide（与「上移/下移」按钮同源·内部兜到顶到底/非内容页/记撤销）');
  assert.ok(keyFn.indexOf('movePageIntentOf(ev)') < keyFn.indexOf('ev.altKey'), 'movePageIntentOf 判定必须先于「带修饰键就早退」（否则 Alt+↑/↓ 被提前拦掉·移页失效）');
  // 复制此页 Ctrl/⌘+D 接线在位、且守四条：①先 preventDefault 掉浏览器「收藏此页」对话框（无论在不在改文字·和 Ctrl/⌘+S 同族）
  // ②正改文字时早退不真复制（只吞收藏·不打断输入）③同一副「页面动作可用」条件（可视化 + 自研 canRedesign）④走「复制此页」按钮同一条 duplicateSlide。
  // 且必须先于「带修饰键就早退」（它是 Ctrl/⌘ 组合）。注意顺序铁律：preventDefault 要在「改文字早退」**之前**（改文字也要吞掉收藏对话框）。
  assert.ok(keyFn.includes('isDuplicateKey(ev)'), '要在编辑态键盘处理里判定 Ctrl/⌘+D（isDuplicateKey）');
  const dupBranch = keyFn.slice(keyFn.indexOf('isDuplicateKey(ev)'));
  assert.ok(/isDuplicateKey\(ev\)[\s\S]*?ev\.preventDefault\(\)[\s\S]*?isEditableTarget\(ev\.target\)\)\s*return/.test(dupBranch), '复制键必须先 preventDefault（认领掉浏览器「收藏此页」对话框）再判「改文字早退」——改文字时也要吞掉收藏对话框、只是不真复制');
  assert.ok(dupBranch.includes("mode.value === 'visual'") && dupBranch.includes('canRedesign.value'), 'Ctrl/⌘+D 复制只在「页面」动作可用时接管（可视化 + 自研 PPT·与「复制此页」按钮同一副可用条件）');
  assert.ok(/duplicateSlide\(\)/.test(dupBranch), 'Ctrl/⌘+D 最终落到 duplicateSlide（与「复制此页」按钮同源·内部守非内容页·走 applyDeckOp 记撤销+重渲精确回选）');
  assert.ok(keyFn.indexOf('isDuplicateKey(ev)') < keyFn.indexOf('ev.altKey'), 'isDuplicateKey 判定必须先于「带修饰键就早退」（否则 Ctrl/⌘+D 被提前拦掉·复制失效）');
  // 快捷键要「让用户发现」：撤销键写进「返回上一步」按钮、保存键写进「另存为」按钮；移页/复制键随右键菜单项显示（buildPageMenu 配 kbd 提示）——不然新加的键谁也不知道能按（藏着＝白做）。
  // 快捷键写法由 hotkeyLabel 按系统给出：苹果设备显示 ⌘Z，其他系统显示 Ctrl+Z。
  assert.match(panel, /<button[^>]*:title="`撤销上一步操作（\$\{hotkeyLabel\('Mod\+Z'\)\}）`"[^>]*@click="undo"/, '「返回上一步」按钮的悬停提示要点出撤销快捷键（让用户发现这个快捷键）');
  assert.ok(/@click="redo"/.test(panel), '要有「重做」按钮接到 redo()（撤销的对称件·撤多了能找回）');
  assert.match(panel, /<button[^>]*:title="`重做刚撤销的一步（\$\{hotkeyLabel\('Mod\+Y'\)\} 或 \$\{hotkeyLabel\('Mod\+Shift\+Z'\)\}）`"[^>]*@click="redo"/, '「重做」按钮的悬停提示要点出快捷键（让用户发现）');
  assert.match(panel, /<button[^>]*:title="`[^`]*另存为[^`]*（\$\{hotkeyLabel\('Mod\+S'\)\}）`"[^>]*@click="saveEdit"/, '「另存为」按钮的悬停提示要点出保存快捷键（让用户发现这个快捷键）');
  // 移页 Alt+↑/↓、复制 Ctrl+D 的「让用户发现」现随右键菜单项行尾灰字显示（buildPageMenu 给每项配 kbd）——菜单模板要真把 it.kbd 渲出来。
  assert.ok(panel.includes('pe-pagemenu-kbd') && panel.includes('it.kbd'),
    '右键菜单每项要显示其键盘快捷键提示（buildPageMenu 配的 Alt+↑/↓、Ctrl+D·让用户发现·藏着＝白做）');
  assert.ok(panel.includes('ref="railScroll"'), '缩略图容器要有 railScroll 引用（键盘翻页后把新选中页滚进视野+聚焦跟手）');
  // 「选中即可见」统一收口：选中页一变就把那张缩略图滚进视野——尤其「新增一页/复制此页」在长 deck 末尾插页、选中新页却在视野外＝以为没反应
  assert.ok(panel.includes('function scrollSelThumbIntoView'), '要有「把选中缩略图滚进视野」的函数 scrollSelThumbIntoView');
  assert.ok(/watch\(\s*sel\b/.test(panel), 'watch(sel)：选中页一变就滚进视野（点选/键盘翻页/新增·复制·删除·换版式回选/退出放映回选都覆盖·长 deck 也总看得到当前页）');
  // 「一打开就能用键盘」收口：@keydown 挂在根 <aside> 上，焦点没进面板时方向键/Ctrl+Z/Ctrl+S 都不冒泡到这——
  // 故根 aside 必须 tabindex=-1（可编程聚焦、不进 Tab 序列）、且 onMounted 时把焦点落上去，否则用户一打开按方向键没反应、以为快捷键坏了。
  assert.ok(/<aside[^>]*\btabindex="-1"/.test(panel), '面板根 <aside> 要 tabindex="-1"（可编程聚焦承接键盘·不占 Tab 位）');
  assert.ok(/<aside[^>]*\bref="rootEl"/.test(panel), '面板根 <aside> 要有 rootEl 引用（onMounted 据此聚焦）');
  assert.ok(/onMounted\([\s\S]*?rootEl\.value\?\.focus\(\)/.test(panel), 'onMounted 要把焦点落到面板根（一打开键盘立刻可用·模态面板标准聚焦收口）');
  assert.ok(/\.pe:focus\s*\{\s*outline:\s*none/.test(panel), '面板根聚焦时不画大轮廓（.pe:focus outline:none·焦点提示落在选中缩略图高亮上·内部控件聚焦样式照旧）');
  // 焦点故事的另一端：退出放映（stopPresent）后也要把焦点收回面板根，否则放映→编辑切回来方向键又不冒泡（放映用全局监听、退出后回到面板作用域）。
  // 同样先确认右边界（其后的 selThumbEl）真的在函数之后，避免边界串改名后切片滑到文件末尾、断言假绿（与 keyFn 同一道防线）。
  const stopFnStart = panel.indexOf('function stopPresent');
  const stopFnEnd = panel.indexOf('function selThumbEl', stopFnStart);
  assert.ok(stopFnStart >= 0 && stopFnEnd > stopFnStart, 'stopPresent 函数体的右边界（其后的 selThumbEl）必须找得到——否则切片滑到文件末尾、断言假绿');
  const stopFn = panel.slice(stopFnStart, stopFnEnd);
  assert.ok(stopFn.includes('rootEl.value?.focus()'), '退出放映后要把焦点收回面板根（放映→编辑切回来键盘立刻接着可用·与「打开即可用」同一道收口）');
});

// —— PPT 在线编辑·撤销/重做栈 pptUndoRedo 纯函数真跑 + 面板接线钉死（撤销早有、这次补上「重做」找回撤多的一步）——
//   past＝可回退旧快照、future＝被撤销掉可重做回去的快照。撤销＝past 顶弹出、当前压 future；重做＝future 顶弹出、当前压回 past；
//   一有新改动落定就清空 future（标准语义：另走一条路后旧重做链作废）。栈算术全在 utils/pptUndoRedo，逐条真跑；再校面板真接了这套。
test('PPT 在线编辑·撤销/重做栈：pushCommit/popUndo/popRedo 纯函数真跑（撤销→重做原路返回·新改动清空重做链·容量上限从最旧端裁·不就地改栈）+ 面板 future 栈/canRedo/redo 接线在位', async () => {
  const { pushCommit, popUndo, popRedo } = await import('../../frontend/src/utils/pptUndoRedo.js');

  // ① pushCommit：压入旧基线、按上限从最旧端裁、返回新数组（绝不就地改入参）
  const base = ['x'];
  const pushed = pushCommit(base, 'y', 60);
  assert.deepEqual(pushed, ['x', 'y'], '压入把旧基线接到 past 末尾');
  assert.deepEqual(base, ['x'], 'pushCommit 绝不就地改传入的 past（原数组纹丝不动·便于快照式撤销）');
  assert.deepEqual(pushCommit(['a', 'b', 'c'], 'd', 2), ['c', 'd'], '超上限：从最旧端（栈底）裁到只剩 cap 份');
  const full = Array.from({ length: 60 }, (_, i) => String(i));
  const capped = pushCommit(full, 'new', 60);
  assert.equal(capped.length, 60, '到上限后再压仍恒定 60 份（不无限积累）');
  assert.equal(capped[0], '1', '溢出裁掉的是最旧那份（"0" 被丢）');
  assert.equal(capped[capped.length - 1], 'new', '最新那份留在末尾');

  // ② popUndo：空 past → null；否则弹 past 顶当 applied、把 leaving 压进 future；不就地改入参
  assert.equal(popUndo([], [], 's'), null, 'past 空 → null（无可撤销）');
  const pastA = ['s0', 's1'];
  const futA: string[] = [];
  const u = popUndo(pastA, futA, 's2');
  assert.deepEqual(u, { past: ['s0'], future: ['s2'], applied: 's1' }, '撤销：弹出 s1 回放、当前 s2 压进 future');
  assert.deepEqual(pastA, ['s0', 's1'], 'popUndo 不就地改 past');
  assert.deepEqual(futA, [], 'popUndo 不就地改 future');

  // ③ popRedo：空 future → null；否则弹 future 顶当 applied、把 leaving 压回 past；不就地改入参
  assert.equal(popRedo([], [], 's'), null, 'future 空 → null（无可重做）');
  const r = popRedo(['s0'], ['s3', 's2'], 's1');
  assert.deepEqual(r, { past: ['s0', 's1'], future: ['s3'], applied: 's2' }, '重做：弹出 s2 回放、当前 s1 压回 past');

  // ④ 端到端一整轮（照面板真实用法：commit=新改动落定·undo/redo=换栈+回放 applied 当新的 lastCommitted）——
  //    撤销能一路回退、重做能原路返回、撤销后一有新改动就把重做链清掉（绝不跳回已分叉的旧未来）。
  let past: string[] = [];
  let future: string[] = [];
  let lc = 's0'; // lastCommitted：当前落定态
  const commit = (next: string) => {
    if (next !== lc) { past = pushCommit(past, lc, 60); future = []; lc = next; }
  };
  const undo = () => { const s = popUndo(past, future, lc); if (s) { past = s.past; future = s.future; lc = s.applied; } };
  const redo = () => { const s = popRedo(past, future, lc); if (s) { past = s.past; future = s.future; lc = s.applied; } };
  commit('s1'); commit('s2'); commit('s3');
  assert.equal(lc, 's3', '连改三步后当前落在 s3');
  assert.deepEqual(past, ['s0', 's1', 's2'], '三步旧基线都在 past');
  undo(); assert.equal(lc, 's2', '撤销一步 → s2');
  undo(); assert.equal(lc, 's1', '再撤销 → s1');
  assert.deepEqual(future, ['s3', 's2'], '撤销掉的 s3、s2 都进了 future 待重做');
  redo(); assert.equal(lc, 's2', '重做 → 原路返回 s2');
  redo(); assert.equal(lc, 's3', '再重做 → 回到 s3（撤销/重做严格互逆）');
  assert.deepEqual(future, [], '全部重做完 future 空');
  undo(); assert.equal(lc, 's2', '再撤销回 s2（future 又有 s3）');
  assert.deepEqual(future, ['s3'], '此刻可重做回 s3');
  commit('s9'); // 撤销后来了个新改动：重做链必须作废
  assert.equal(lc, 's9', '新改动落定 → s9');
  assert.deepEqual(future, [], '新改动一落定就清空 future（旧重做链 s3 作废·标准语义）');
  redo(); assert.equal(lc, 's9', '此时重做是空操作（future 已清）——绝不跳回已分叉的旧未来 s3');

  // ⑤ 面板真接了这套栈（同一逻辑只留一处·门禁真跑的就是它）
  const panel = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(panel.includes("from '../utils/pptUndoRedo'"), '撤销/重做栈必须走 utils/pptUndoRedo（纯栈算术单一真源）');
  assert.ok(panel.includes('pushCommit') && panel.includes('popUndo') && panel.includes('popRedo'), '三支栈函数都要接进面板');
  assert.ok(/const future = ref<string\[\]>\(\[\]\)/.test(panel), '要有 future（重做）快照栈 ref');
  assert.ok(/const canRedo = computed\(\(\) => future\.value\.length > 0 && !busy\.value\)/.test(panel), 'canRedo：有可重做的且不忙时才亮（与 canUndo 对称）');
  assert.ok(/:disabled="!canRedo"/.test(panel), '「重做」按钮按 canRedo 置灰（没可重做的就灰着）');
  // undo 真走 popUndo、redo 真走 popRedo：精确切出各自函数体（边界找不到就红·防切片滑到文件末尾假绿）
  const undoStart = panel.indexOf('function undo');
  const redoStart = panel.indexOf('function redo');
  const restoreStart = panel.indexOf('function restoreOriginal');
  assert.ok(undoStart >= 0 && redoStart > undoStart && restoreStart > redoStart, 'undo→redo→restoreOriginal 三个函数依次找得到（切片边界都在·不假绿）');
  assert.ok(panel.slice(undoStart, redoStart).includes('popUndo('), 'undo() 真调 popUndo（撤销走单一真源栈算术）');
  assert.ok(panel.slice(redoStart, restoreStart).includes('popRedo('), 'redo() 真调 popRedo（重做走单一真源栈算术）');
  // 新改动落定要清空 future：scheduleHistory 里 pushCommit 与 future.value=[] 同处一段（另走一条路后重做链作废）
  const schedStart = panel.indexOf('function scheduleHistory');
  assert.ok(schedStart >= 0 && undoStart > schedStart, 'scheduleHistory 在 undo 之前（切片边界在）');
  const schedFn = panel.slice(schedStart, undoStart);
  assert.ok(schedFn.includes('pushCommit(') && schedFn.includes('future.value = []'), '新改动落定：压 past 的同时清空 future（标准撤销/重做语义·绝不留已分叉的旧重做链）');
  // 每个「硬重置」点（还原初始 / 换新 PPT / 定格初始）都要把 future 一并清掉，否则重做会跳回作废的旧状态
  assert.ok(panel.includes('硬回初始版本：撤销/重做两条链一并清空'), '「还原初始版本」要连 future 一起清');
  assert.ok(panel.includes('连重做链一起清'), '换一份新 PPT 要连 future 一起清');
  assert.ok(panel.includes('定格初始版本：撤销/重做两条链都从空开始'), '定格初始版本时 future 从空开始');
});
// —— 图片查看器拆出 utils/imageview.ts（2026-08-23 方案 7.8 状态下沉第五片）——
//   灯箱（←→翻看·显示真实分辨率）、缩略图墙（全选/反选/Shift 连选/懒加载·批量下载三档）、坏图重试，原先全在
//   ChatHome.vue 里。这里钉死：①接线（组合式收 convImages+showToast）；②「批量拿走」三档不弱化（1 张直下→
//   选文件夹直存→zip 兜底）＋失败逐张跳过如实计数（绝不静默丢）；③连选语义（锚点+整段套用锚点状态）；
//   ④打开快照（边看边生成新图不搅局）；⑤灯箱翻页在列表边界绝不动。
test('图片查看器拆出 imageview.ts：接线完整 + 批量下载三档/连选/快照语义不弱化（2026-08-23）', () => {
  const home = readChatHomeSrc();
  // ①接线：ChatHome 以 convImages+showToast 接组合式，convImages 仍从消息派生
  assert.match(home, /import \{ useImageViewer \} from '\.\.\/utils\/imageview'/, 'ChatHome 必须引入 useImageViewer');
  assert.match(home, /const convImages = computed<string\[\]>\(\(\) => messages\.value\.flatMap\(\(m\) => m\.images \|\| \[\]\)\)/, 'convImages 必须仍从当前消息派生（图列表的权威来源）');
  assert.match(home, /\} = useImageViewer\(convImages, showToast\)/, '图片查看器必须以 convImages+showToast 接线');
  // ②批量下载三档：1 张直下 → 选文件夹直存（File System Access·用户取消什么都不做）→ zip 兜底
  assert.match(home, /if \(idxs\.length === 1\) \{[\s\S]{0,80}await downloadImage\(list\[idxs\[0\]\]\)/, '只勾 1 张必须直接下这张（不弹夹不打包）');
  assert.match(home, /if \(await saveImagesToChosenDir\(list, idxs, stamp\)\) return;/, '多张必须先试「选文件夹直存」');
  assert.match(home, /name === 'AbortError'\) return true; \/\/ 用户取消：什么都不做/, '用户取消文件夹选择必须什么都不做（绝不偷偷塞默认下载夹）');
  assert.match(home, /const zip = zipStoreBytes\(entries\)/, '浏览器不支持选夹必须退回 zip 一次打包下载');
  assert.match(home, /已打包下载 \{0\} 张（\{1\} 张没能取回）', \[entries\.length, fail\]/m, '取图失败必须逐张跳过并如实计数（绝不静默丢）');
  // ③连选语义：Shift 把锚点到目标整段套用锚点状态（一个手势连选/连消一整段·段外绝不动）
  assert.match(home, /if \(anchorSelected\) s\.add\(j\);[\s\S]{0,40}else s\.delete\(j\);/, 'Shift 连选必须整段套用锚点状态');
  // ④打开快照：打开时 slice 快照，边看边生成新图不搅局
  assert.match(home, /galleryList\.value = convImages\.value\.slice\(\);/, '打开图片墙必须做快照（新图不搅下标/选中）');
  // ⑤灯箱翻页边界：nextImageUrl 到头返回 null（原地不动）
  assert.match(home, /return ni >= 0 && ni < list\.length \? list\[ni\] : null;/, '灯箱翻页在列表边界必须原地不动');
});

// —— 生图选 gpt-image-2 → 对话联动切同厂旗舰对话款 gpt-5.6-sol（用户 2026-07-04；2026-07-10 升 GPT-5.6）——
//   中转站 gpt-image-2 与旗舰对话款同厂同密钥，二者本就成套；
//   点选生图即把「对话＋生图」配齐，免得只切了生图、对话还停在别家。
//   ① 真跑 ID 解析纯函数（前端 utils/modelPairing.ts·tsx 直接执行）：先认现行旗舰 gpt-5.6-sol，
//      再认任一同世代 gpt-5.6*（含带后缀变体），老站仍挂 gpt-5.5 也兜得住；该服务商一个都没有
//      就返回 undefined——宁可不切，也绝不用一个不存在的 ID 顶掉用户对话（那会把对话打瘸）。改坏任一条＝当场红灯。
//   ② 源码门禁：ModelManager 只在「选中 gpt-image-2」时联动、再点取消生图不动对话、走同一个 providerId。
test('生图 gpt-image-2 → 对话联动同厂旗舰 gpt-5.6-sol：ID 解析真跑 + 联动接线在位（一个同款都没有绝不乱切）', async () => {
  const { pairedChatModelForImage } = await import('../../frontend/src/utils/modelPairing.js');

  // ① 中转站兜底清单 → 精确认到旗舰 gpt-5.6-sol
  assert.equal(pairedChatModelForImage(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']), 'gpt-5.6-sol', '中转站：对话联动切到旗舰 gpt-5.6-sol');
  // ② 中转站清单（presetModels 首项 gpt-5.6-sol，夹在一堆媒体/别家对话模型里）→ 仍认到 gpt-5.6-sol
  assert.equal(
    pairedChatModelForImage(['gpt-5.6-sol', 'glm-5.2', 'claude-opus-4-8', 'gpt-image-2', 'sora-2', 'doubao-tts-2.0']),
    'gpt-5.6-sol',
    '中转站：从整份清单里认出旗舰 gpt-5.6-sol 联动',
  );
  // ③ 自动检测出的带后缀变体（自动检测可能返回 gpt-5.6-sol-2026xxxx）→ 正则兜底认到，与后端自动勾选口径一致
  assert.equal(pairedChatModelForImage(['gpt-5.6-terra-2026abcd']), 'gpt-5.6-terra-2026abcd', '带后缀的同世代变体也认（正则兜底，同后端登录勾选口径）');
  assert.equal(pairedChatModelForImage(['gpt-5.6-terra', 'gpt-5.6-sol']), 'gpt-5.6-sol', '精确旗舰 gpt-5.6-sol 优先于任何变体（顺序无关）');
  // ④ 老世代兜底：账户/中转站只挂旧款 gpt-5.5 时仍认得到（现行旗舰缺席才退而求其次）
  assert.equal(pairedChatModelForImage(['gpt-5.5', 'gpt-4o']), 'gpt-5.5', '没有 5.6 时退认老款 gpt-5.5（旧站不漏配）');
  // ⑤ 该服务商没有任何同款对话模型 → 返回 undefined：宁可不切，绝不拿不存在的 ID 打瘸对话
  assert.equal(pairedChatModelForImage(['dall-e-3', 'sora-2', 'gpt-4o']), undefined, '没有同款对话模型就不切（绝不用错 ID 顶掉对话）');
  assert.equal(pairedChatModelForImage([]), undefined, '空清单 → 不切');

  // ② 源码门禁：ModelManager 联动接线（同一逻辑只留一处，改断当场红灯）
  const mm = fs.readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import \{[^}]*pairedChatModelForImage[^}]*\} from '\.\.\/utils\/modelPairing'/.test(mm), 'ModelManager 必须用 modelPairing 纯函数（门禁真跑的就是它，绝不再内联另写一份）');
  assert.ok(mm.includes("t === 'image' && model === 'gpt-image-2' && !same"), '只在**选中** gpt-image-2 时联动（再点一次取消生图时 same=true，绝不动对话）');
  assert.ok(mm.includes('void setDefault(providerId, chatModel)'), '联动必须切到**同一个 providerId**（同厂那口）的对话，绝不串到别家');
});

// —— 生图单选：中转站真实的 gpt-image-2 绝不因"角色指向本站别的模型"就被点亮（用户 2026-07-04 实测）——
//   实测 bug：选中中转站别的生图模型（如 gemini-3.1-flash-image-preview）时，同站那个**真实**同名 gpt-image-2
//   也跟着高亮、还取消不掉——「生图选中两个不合理」。根因＝isActive 里 gpt-image-2 的特例只按服务商匹配。
//   修法＝一律精确匹配 {服务商,模型}。
test('生图单选：中转站真实 gpt-image-2 只在真选它时高亮，绝不跟着别的模型一起点亮', async () => {
  const { imageChipActive } = await import('../../frontend/src/utils/modelPairing.js');
  const RELAY = 'relay-1';

  // 角色＝中转站的 gemini（用户真正选的那个）
  const roleGemini = { providerId: RELAY, model: 'gemini-3.1-flash-image-preview' };
  assert.equal(imageChipActive(RELAY, 'gemini-3.1-flash-image-preview', roleGemini), true, '真选的中转站模型：高亮');
  assert.equal(
    imageChipActive(RELAY, 'gpt-image-2', roleGemini),
    false,
    '★核心：中转站真实 gpt-image-2 没被选，绝不因角色指向本站别的模型就点亮（否则就是"选中两个·取消不掉"）',
  );

  // 角色＝中转站的 gpt-image-2（用户真选它）→ 只有它高亮，gemini 不高亮
  const roleRelayImg = { providerId: RELAY, model: 'gpt-image-2' };
  assert.equal(imageChipActive(RELAY, 'gpt-image-2', roleRelayImg), true, '真选中转站 gpt-image-2：高亮');
  assert.equal(imageChipActive(RELAY, 'gemini-3.1-flash-image-preview', roleRelayImg), false, '没选的模型不高亮');

  // 没配生图角色 → 全不高亮
  assert.equal(imageChipActive(RELAY, 'gpt-image-2', null), false, '未配生图角色：不高亮');

  // 源码门禁：ModelManager.isActive 必须用这个纯函数判定生图卡（同一逻辑只留一处，绝不再内联另写 gpt-image-2 特判）
  const mm = fs.readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import \{[^}]*imageChipActive[^}]*\} from '\.\.\/utils\/modelPairing'/.test(mm), 'ModelManager 必须从 modelPairing 导入 imageChipActive');
  assert.ok(mm.includes('imageChipActive(providerId, model, r)'), 'isActive 生图分支必须调用 imageChipActive 判定（绝不再内联另写一份 gpt-image-2 特判）');
  assert.ok(!/model === 'gpt-image-2'\) return r\?\.providerId === providerId/.test(mm), '旧的"只按服务商匹配"内联特判必须已删除（否则中转站同名模型还会误点亮）');
});

// —— 大模型朗读音色可选（用户 2026-07-03「用语音合成大模型朗读，能否在使用体验页面设置嗓音或者音色？
//    就像本地语音合成/浏览器嗓音那样？」）——
//   链路：「使用体验 → 朗读语音」大模型档音色下拉 ←GET /api/chat/tts/voices（后端 spawn 引擎 tts-voices：
//   MiniMax＝官方系统音色榜单离线列出 / 灵刻＝问平台该模型的参数定义 / 其它厂商如实空列表）→ 选中存
//   app.modelVoiceId（持久化）→ 朗读与试听请求都真带 voiceId（POST /tts 本就透传给引擎 generate_speech）。
//   下拉列不出的克隆音色走「自定义音色 ID」逃生口；音色列表取不到绝不挡朗读。
//   音色选中却不生效的病根（灵刻 generate_speech 收了 voice_id/speed 却悄悄丢掉）已根治并有引擎门禁；
//   这里钉死整条接线——谁把链路改断（后端路由没了 / 前端不带 voiceId / 存储不持久化）当场红灯。
test('大模型朗读音色：列表接口+音色下拉+朗读试听真带 voiceId 整条接线在位', () => {
  // ① 后端：GET /tts/voices 路由（登录+chat 权限）→ runEngineTtsVoices spawn 引擎 tts-voices
  const routesSrc = readChatFamilySrc();
  assert.ok(routesSrc.includes("r.get('/tts/voices', requireAuth, requirePermission('chat')"), '后端必须有 GET /tts/voices（带登录与 chat 权限闸）');
  assert.ok(routesSrc.includes('runEngineTtsVoices({ speechGen }, { client: res, owner: a.username })'), '/tts/voices 必须真问引擎（当前语音合成模型的音色列表）');
  assert.ok(routesSrc.includes('configured: false, voices: []'), '没配语音合成模型 → 如实回 configured:false（前端隐藏下拉，不装样子）');
  // unit/voice-pool.test.ts 实际启动 tts-voices，解析没有尾换行的音色列表。

  // ② 引擎：tts-voices 子命令 + 三路分流 + 灵刻 voice/speed 真进请求体（不再悄悄丢掉）
  const cliPy = readEngineCliSrc().replace(/\r\n/g, '\n');
  assert.ok(cliPy.includes('def cmd_tts_voices') && cliPy.includes('"tts-voices"'), '引擎必须有 tts-voices 子命令');
  const ttsPy = fs.readFileSync(new URL('../../../engine/owlagent_engine/tts.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(ttsPy.includes('def list_speech_voices') && ttsPy.includes('MINIMAX_VOICES'), '引擎必须有音色列表分流（MiniMax 内置榜单/灵刻问平台/其它空）');
  assert.ok(ttsPy.includes('"male-qn-qingse"'), 'MiniMax 榜单首项必须与不传音色时的兜底一致');
  const lingkePy = fs.readFileSync(new URL('../../../engine/owlagent_engine/lingke.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(lingkePy.includes('_VOICE_PARAM_NAMES'), '灵刻必须认得 schema 里的音色类参数');
  assert.ok(lingkePy.includes('voice=(voice_id or "").strip()'), '灵刻 generate_speech 必须把用户选的音色真传进 _build_params（悄悄丢掉的病根已根治）');

  // ③ 前端：偏好持久化 + 大模型档下拉/自定义逃生口 + 朗读与试听都带 voiceId + 恢复出厂清空
  const appStoreSrc = fs.readFileSync(new URL('../../frontend/src/stores/app.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(appStoreSrc.includes("modelVoiceId: 'owlagent.modelVoiceId'") && appStoreSrc.includes('setModelVoiceId'), 'app store 必须持久化大模型朗读音色');
  assert.ok(appStoreSrc.includes("this.setModelVoiceId('')"), '恢复朗读出厂设置必须连大模型音色一起清');
  const voicePanel = fs.readFileSync(new URL('../../frontend/src/components/VoicePanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(voicePanel.includes("apiGet<") && voicePanel.includes("'/api/chat/tts/voices'"), '「使用体验」大模型档必须真问后端拿音色列表');
  assert.ok(voicePanel.includes("'__custom__'"), '必须留「自定义音色 ID」逃生口（克隆音色不在榜单里也能用）');
  assert.ok(voicePanel.includes('voiceId: app.modelVoiceId || undefined'), '试听必须带上选中的音色（所听即所得）');
  const home3 = readChatHomeSrc().replace(/\r\n/g, '\n'); // 2026-08-24 朗读族拆 utils/speakrun.ts——合成请求在 speakrun，合并读
  assert.ok(home3.includes('voiceId: app.modelVoiceId || undefined'), '对话朗读（手动+自动流式）必须带上选中的音色');
});

// —— 火山语音「一把方舟密钥配到底」（用户 2026-07-08 #549 澄清并**更正** #548；本闸守住不被回退）——
//    用户明确：生图/视频/语音这些多模态，都是「输入火山方舟一个密钥、一次性配置好、无需单独配」。故 #548 我下的
//    「语音得另配、方舟密钥配不了语音」是错的、已更正：火山方舟(ark)预设保存时把语音合成/识别也一并配好——引擎
//    volcvoice.py 认到火山地址即把语音流量内部改打 openspeech、复用这把方舟密钥当 X-Api-Key（同一套「计划 plan」体系
//    单密钥）。那条旧的「点朗读 401」多半是「语音服务尚未在控制台开通」这一步没做，不是「密钥不对、要换另一把」。
//    【2026-08-15 更新·用户指令「把方舟一键配置放到这个页面，替换这里的火山语音·豆包」】「添加模型」页原
//    「火山语音·豆包」备用卡退役，原位换成「⚡ 方舟一键配置」卡（贴一把密钥→后端真调方舟 /models 拉账号实有模型→
//    按能力归类各选最新型号，一次配齐对话/生图/视频/3D/语音，只补空缺不动既有指派）。只有语音控制台
//    App ID:Access Token 旧凭据的少数用户改走「自定义语音模型」手填 openspeech 地址，引擎 volcvoice 照样接管。
test('添加模型：方舟一键配置替换「火山语音·豆包」·一把密钥配齐全部多模态（含语音）', async () => {
  const form = fs.readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const iVolces = form.indexOf("key: 'volces'");
  const iArk = form.indexOf("key: 'arksetup'");
  const iMinimax = form.indexOf("key: 'minimax'");
  assert.ok(iVolces >= 0 && iArk > iVolces && iMinimax > iArk, '「方舟一键配置」卡在火山方舟之后、MiniMax 之前（替换原「火山语音·豆包」的位置）');
  const volcesBlock = form.slice(iVolces, iArk);
  const arkBlock = form.slice(iArk, iMinimax);

  // —— 火山方舟（ark 密钥）：一把密钥把语音合成/识别也一并配好（用户 #549「一次性配置好、无需单独配」）——
  assert.ok(/voice:\s*'doubao-seed-tts-2\.0'/.test(volcesBlock), '火山方舟 presetDefaults 必须把语音合成配成 doubao-seed-tts-2.0（一把方舟密钥配到底）');
  assert.ok(/asr:\s*'doubao-seed-asr-2\.0'/.test(volcesBlock), '火山方舟 presetDefaults 必须把语音识别配成 doubao-seed-asr-2.0（一把方舟密钥配到底）');
  assert.ok(volcesBlock.includes("'doubao-seed-tts-2.0'") && volcesBlock.includes("'doubao-seed-asr-2.0'"), '火山方舟 presetModels 必须带语音合成/识别两模型（选中即用同一把方舟密钥）');
  assert.ok(/chat:\s*'glm-5\.2'/.test(volcesBlock) && /video:\s*'doubao-seedance-1\.5-pro'/.test(volcesBlock), '语音归队不该动到别的用途：火山方舟一把密钥仍把对话/视频等一并配好');

  // —— ⚡ 方舟一键配置：替换原「火山语音·豆包」备用卡（用户 2026-08-15 指令）——
  assert.ok(!form.includes("key: 'volcvoice'"), '原「火山语音·豆包」备用预设已退役（语音随方舟密钥自动配好，无需单列）');
  assert.ok(/name:\s*'火山方舟一键配置'/.test(arkBlock), '新卡名为「火山方舟一键配置」（用户同日定名：去掉⚡、叫全名）');
  assert.ok(/kind:\s*'ark'/.test(arkBlock), '新卡走专属 kind=ark 一键配置视图（非通用 API Key 表单）');
  assert.ok(/'\/api\/models\/providers\/ark-autosetup'/.test(form), '一键配置调用后端 ark-autosetup 接口（拉账号实有模型自动归类）');
  assert.ok(/if \(p\.kind === 'ark'\) return true;/.test(form), '每个标签页都放出「方舟一键配置」卡');
  // 【同日追加·用户红框指令】①模型页头部的「⚡ 方舟一键配置」按钮去掉（流程已整体进「添加模型」页·同一逻辑只留一处）；
  // ②添加模型页右上角「✕」关闭去掉（用底部「← 返回列表」收尾，主列表页照旧）；③「火山方舟」预设卡改名「火山方舟月订Plan」（与按量 API 的一键配置区分）。
  const mgr = fs.readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!mgr.includes('ark-autosetup') && !mgr.includes('ark-btn'), 'ModelManager 头部方舟一键配置按钮/流程已移除（挪进 ModelConfigForm，同一逻辑只留一处）');
  assert.ok(/v-if="!adding"\s+class="x"/.test(mgr), '「✕」关闭只在主列表页显示，添加模型页不显示（红框去掉）');
  assert.ok(/name:\s*'火山方舟月订Plan'/.test(form), 'volces 预设卡改名「火山方舟月订Plan」');
  // 【同日再追加】①「测试连通」（用户「火山方舟一键配置也要有测试连通的功能」）：先验密钥真能用、不保存任何配置；
  // ②向量一并自动配好（用户「向量大模型如果有的话就一起配置好」·实测该密钥有 8 个 embedding 模型）；
  // ③与「一键配置」共用同一份取清单逻辑（arkFetchModels，绝不各写一套）。
  const mroutes = fs.readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(mroutes.includes("'/providers/ark-test'"), '后端要有 /providers/ark-test 测试连通接口（只验证、不保存配置）');
  assert.ok(/const arkFetchModels/.test(mroutes) && mroutes.includes('与「测试连通」共用'), '取清单逻辑收敛为 arkFetchModels 一份（ark-test 与 ark-autosetup 共用）');
  assert.ok(/\{ role: 'embedding', label: '向量' \}/.test(mroutes), '一键配置把「向量」也纳入自动指派（用户明令·只填空缺不覆盖既有选择）');
  assert.match(mroutes, /pickRoleModel\(candidate, role\)/);
  assert.equal(pickRoleModel({ type: 'openai-compatible', models: ['doubao-embedding-vision-251215', 'doubao-embedding-text-240715'] }, 'embedding'), 'doubao-embedding-text-240715', '方舟向量优先选文本模型');
  assert.ok(form.includes('测试连通') && form.includes('runArkTest'), '一键配置视图要有「测试连通」按钮（先验密钥、再一键配置）');

  // —— ⭐ 插件化四件套（用户 2026-08-15 目标「以实现目标为准」）：能力插件目录/能力自知/仅追加会话日志/三方案选择器 ——
  const capCat = fs.readFileSync(new URL('../src/plugins/capability-catalog.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/九大类|模型.*工具.*技能.*会话.*沙箱.*存储.*循环.*调度.*UI/s.test(capCat), '能力目录必须覆盖 模型/工具/技能/会话/沙箱/存储/循环/调度/UI 九大类');
  assert.ok(capCat.includes('buildCapabilityBrief'), '能力目录要产出「能力自知」总览（模型知道自己有什么才等于存在）');
  const pluginsRoutes = fs.readFileSync(new URL('../src/plugins/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(pluginsRoutes.includes("'/system-modules'"), '插件页要有 GET /api/plugins/system-modules（所有 agent 能力=插件、全可见）');
  const chatRoutesSrc = readChatFamilySrc();
  assert.ok(chatRoutesSrc.includes('capabilityBrief: buildCapabilityBriefFor'), '对话 payload 要带能力自知总览');
  assert.ok(chatRoutesSrc.includes("r.get('/journal'") && chatRoutesSrc.includes("r.post('/fork'"), '要有会话日志查询与分叉接口（恢复/分叉/检索/回放共用同一事件流）');
  const jobsSrc2 = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(jobsSrc2.includes('journals') && jobsSrc2.includes('journalWrite') && jobsSrc2.includes('system_prompt'), 'jobs 要把 系统提示词/注入/工具调用/方案选择 写进仅追加会话日志');
  // 2026-08-22 收口：会话日志有界化——超上限原子截尾（保尾·行边界切开）+ 删除会话连带清日志文件（孤儿只增不减）
  assert.ok(/JOURNAL_MAX_BYTES[\s\S]{0,400}?journalTrimTail/.test(jobsSrc2), '会话日志必须有体量闸（超上限截尾保最近）');
  assert.ok(/conversations\/delete[\s\S]{0,1200}?journals/.test(chatRoutesSrc), '删除会话必须连带清它的 journals 日志文件');
  const cliSrc2 = readEngineCliSrc().replace(/\r\n/g, '\n');
  assert.ok(cliSrc2.includes('req.get("capabilityBrief")'), '引擎要读 capabilityBrief 并进系统提示');
  const chatHome = readChatHomeSrc();
  assert.ok(chatHome.includes('onPlans') && chatHome.includes('pickOption') && chatHome.includes('30_000'), '前端要有方案卡与 30 秒自动选推荐');
  // —— 方案卡多步向导形态（用户 2026-08-17 截图定稿）：编号选项/自定义/跳过/上一步下一步/✕按推荐补齐执行 ——
  assert.ok(chatHome.includes('normalizePlans') && chatHome.includes('curStep') && chatHome.includes('goStep'), '向导要有步骤规范化+当前步+上一步/下一步');
  assert.ok(chatHome.includes('skipStep') && chatHome.includes('closeWizard') && chatHome.includes('finishWizard'), '向导要有跳过/✕按推荐直接执行/汇总执行');
  assert.ok(chatHome.includes('wiz-nav') && chatHome.includes('wiz-num') && chatHome.includes('plansDone(m)'), '向导模板要有 1/N 导航、编号选项、已选完态');
  // —— 向导卡体验优化（2026-08-17 第二轮）：竖排选项/换步动画/已答 chip 跳回/真走秒倒计时/时限随步数走/单步藏翻页 ——
  assert.ok(chatHome.includes('answeredChips') && chatHome.includes('goStepTo'), '已答步骤要成 chip、可点跳回改选');
  assert.ok(chatHome.includes('plansLeftText') && chatHome.includes('plansLeftPct') && chatHome.includes('wiz-timer'), '倒计时要真走秒+进度条（不是静态文案）');
  assert.ok(chatHome.includes('deadline') && chatHome.includes('timeoutMs'), '时限要落成 deadline 持久化（刷新后续算·绝不重新放水）');
  assert.ok(/30_000 \+ Math\.max\(0, steps\.length - 1\) \* 15_000/.test(chatHome), '时限随步数走：30s 打底·每多一步 +15s');
  assert.ok(chatHome.includes('v-if="plansStepsCount(m) > 1"'), '单步不显示没用的 1/1 翻步');
  // —— 倒计时让位于操作（2026-08-17 真机「正看着就超时按推荐补齐了」）：卡上任何操作（点选/翻步/打字）重新给足一整轮 ——
  assert.ok(chatHome.includes('function touchWizard'), '要有 touchWizard（操作即重置倒计时）');
  const pickBlock = chatHome.slice(chatHome.indexOf('async function pickOption'), chatHome.indexOf('async function pickOption') + 500);
  assert.ok(pickBlock.includes('touchWizard(m)'), '点选必须重置倒计时');
  assert.ok(chatHome.includes('@input="touchWizard(m)"') || chatHome.includes('setWizDraft(m,'), '自定义输入打字必须重置倒计时');
  // 自定义草稿按卡各自存放（同屏两张方案卡不串字）——全局共享 ref 不许回来
  assert.ok(chatHome.includes('function wizDraft') && !chatHome.includes("const plansCustomText = ref("), '自定义输入草稿必须按卡独立（不得共用全局 ref）');
  // —— 落库形态闸（2026-08-17 活体探针真抓的崩）：老代码深拷贝/序列化都按老字段 .items map，
  //    向导形态没有 items → 存盘即崩「Cannot read properties of undefined (reading 'map')」；steps 还会被掐掉。
  //    钉死：进视图/落盘两条路都必须先过 migratePlansShape 归一闸口，绝不许再直接摸 .items。
  assert.ok(chatHome.includes('migratePlansShape'), 'plans 进视图/落盘必须先过 migratePlansShape 迁移闸口');
  const cloneLine = chatHome.split('\n').find((l) => l.includes('plans: m.plans ? migratePlansShape'));
  assert.ok(!!cloneLine, 'cloneMessages 里的 plans 必须走迁移闸口（老数据无 steps 不崩）');
  const serializeIdx = chatHome.indexOf('const wiz = migratePlansShape(m.plans)');
  assert.ok(serializeIdx > 0, 'serializeConv 里的 plans 必须先归一化再落盘（防 .items 崩 + steps 被掐）');
  assert.ok(chatHome.includes('JournalView') && chatHome.includes('journalConvId'), '前端要有会话日志查看器（按来源查看/检索/分叉）');
  const pluginsPanel = fs.readFileSync(new URL('../../frontend/src/components/PluginsPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(pluginsPanel.includes('sysCats') && pluginsPanel.includes('getSystemModules'), '插件页要展示系统能力插件总览（九大类）');
  const sideBar = fs.readFileSync(new URL('../../frontend/src/components/ConversationSidebar.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(sideBar.includes('ctxJournal') && sideBar.includes("e: 'journal'"), '对话右键菜单要有「会话日志」入口');

  // —— 2026-08-15 优化批（用户「全部一口气做完」）：一键备份 / Esc 关弹窗 / vendor 拆包 / tmp 清扫 / 版本号 / 窄屏 / 长对话折叠 / 转换超时按大小放宽 ——
  // ①一键备份：净室 ZIP 打包器 + 管理员流式下载路由（排除 logs/与 .tmp-*；总量逼近 4GB 如实报错绝不写坏 zip）。
  const zipSrc = fs.readFileSync(new URL('../src/core/zip.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function zipDirectoryToChunks/.test(zipSrc) && /export function backupExcluded/.test(zipSrc), 'core/zip.ts 要有流式打包器（纯读、绝不改用户数据）');
  const adminSrc = fs.readFileSync(new URL('../src/admin/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(adminSrc.includes("r.get('/backup'") && adminSrc.includes('requireAdmin'), '一键备份是仅管理员的 GET /api/admin/backup');
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(bootSrc.includes("/api/version"), '要有 /api/version 版本端点（关于页核对当前版本）');
  assert.ok(bootSrc.includes('sweepAtomicLeftovers(roots.appDataRoot'), '启动要清超过 24h 的 .tmp-* 崩溃残留（只删精确命名、绝不误伤——行为由 unit/platform-storage.test.ts 真跑）');
  // ⑧转换超时按输入大小线性放宽（大文件不被固定超时误杀；只放宽绝不收紧）。
  const { scaleTimeout } = await import('../src/core/engine-run.js');
  assert.strictEqual(scaleTimeout(60000, 0), 60000, '小输入超时与基础值完全相同（零回归）');
  assert.ok(scaleTimeout(60000, 2 * 1024 * 1024) > 60000 + 90_000, '2MB 输入至少放宽 90 秒');
  assert.ok(scaleTimeout(60000, 10 * 1024 * 1024 ** 2) <= 60000 + 30 * 60_000, '放宽上限 30 分钟（防失控高位兜底）');
  const erSrc = readEngineRunSrc().replace(/\r\n/g, '\n');
  assert.ok((erSrc.match(/scaleTimeout\(/g) || []).length >= 5, 'pptx2pdf/看图/语音/存Word/翻译 五处默认超时都按体量放宽');
  // ②Esc 关弹窗（统一指令一处补、全部弹窗生效；栈顶才响应防误关外层）。
  const bd = fs.readFileSync(new URL('../../frontend/src/directives/backdropClose.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(bd.includes("'Escape'") && bd.includes('isImeEvent(e)') && bd.includes('bdStack'), 'backdropClose 要支持 Esc 关闭（输入法选词不误关·只关栈顶）');
  // ③vendor 拆包 ⑥窄屏 ⑦长对话折叠。
  const vite = fs.readFileSync(new URL('../../frontend/vite.config.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(vite.includes('manualChunks'), 'vite 构建拆 vendor 包（库长期缓存、发版不用重拉大包）');
  // MaterialsBody 和 FolderKbBody 的样式 2026-12-24 合到 knowledge-tasks.css，断点跟着过去：两处都要引它，窄屏里「目标字数」那一格要独占一行。
  const [mat, folderKb, taskCss] = ['MaterialsBody.vue', 'FolderKbBody.vue', 'knowledge-tasks.css'].map((f) => fs.readFileSync(new URL('../../frontend/src/components/' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
  assert.ok([mat, folderKb].every((s) => s.includes('<style scoped src="./knowledge-tasks.css">') && s.includes('class="kbrow"')) && cssDecls(taskCss, '.kbf', '(max-width: 640px)').flex === '1 1 100%',
    'MaterialsBody 要有窄屏断点（全系统唯一缺适配的大面板）');
  const chat = readChatHomeSrc();
  assert.ok(/const foldFrom = computed/.test(chat) && chat.includes('visibleMessageRows(messages.value, foldFrom.value)')
    && chat.includes('v-for="{ m, i } in visibleMessages"') && chat.includes(':key="msgKey(m)"') && chat.includes(':data-turn="i"')
    && chat.includes('加载更早') && chat.includes('@click="loadEarlier"'), '长对话只遍历可见窗口，展开后保留消息身份和完整会话下标');
  const settings = fs.readFileSync(new URL('../../frontend/src/components/SettingsPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(settings.includes('runBackup') && settings.includes('/api/admin/backup') && settings.includes('/api/version'), '设置页要有「一键备份」入口（仅管理员）与当前版本展示');
});

// —— Seedance 2.5「多模态参考生视频」全链接线（用户 2026-08-15：多张参考图 + 参考视频 + 参考音频 + 自动配音 + 指定比例/时长）——
//    make_video 从「文生/单图首帧」升级为 Seedance 2.x 全模态参考：后端在「有视频意图」时把本对话最近几张图
//    （新→旧·去重·最多 9 张＝官方参考图上限，含 AI 生成过的图）经 payload.sourceImages 下发引擎，
//    引擎 make_video 的 reference_last_images 据此取参考素材；参考视频/音频走公网 URL 透传；
//    resolution/ratio/duration/generate_audio 改走官方推荐的 request body 直传（强校验）。
test('做视频：Seedance 2.5 多模态参考素材全链（后端下发 sourceImages + 引擎参考图池 + 官方 body 直传）', () => {
  const routes = readChatFamilySrc().replace(/\r\n/g, '\n'); // mediaresolve 已并入 family 合并读（resolveRecentImages 随迁）
  const cli = readEngineCliSrc().replace(/\r\n/g, '\n');
  const toolsSrc = readEngineToolsSrc();
  const videoSrc = fs.readFileSync(new URL('../../../engine/owlagent_engine/video.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // 后端：最近几张图（新→旧·去重·上限9）在 wantsVideo 门控下下发，payload 带 sourceImages
  assert.ok(/function resolveRecentImages\(/.test(routes), 'routes 必须有 resolveRecentImages（消息图 + OutputStore 产出图合并·新→旧·去重）');
  assert.ok(/if \(wantsVideo\)/.test(routes) && /sourceImages = recent;/.test(routes), 'sourceImages 只在有视频意图时计算（别为普通消息白读图）');
  assert.ok(/sourceImage, sourceImages, logo/.test(routes), 'payload 必须带上 sourceImages（与 sourceImage 并存·首帧那套零回归）');

  // 引擎入口：cli 读 sourceImages → set_video_sources；单图 sourceImage 老路保留
  assert.ok(cli.includes('req.get("sourceImages")') && cli.includes('set_video_sources'), 'cli 必须把 payload.sourceImages 注入引擎参考图池');
  assert.ok(cli.includes('set_video_source(req.get("sourceImage"))'), '单图 sourceImage（首帧/图生3D/抠图共用）老路必须保留');

  // 引擎工具层：多张参考图/参考视频/参考音频/自动配音/比例 时长 都进了 make_video 的参数表（模型知道能力才等于存在）
  const mv = toolsSrc.slice(toolsSrc.indexOf('"make_video": {'));
  assert.ok(mv.includes('reference_last_images'), 'make_video 参数表必须有 reference_last_images（多张参考图）');
  assert.ok(mv.includes('reference_video_url') && mv.includes('reference_audio_url'), 'make_video 参数表必须有参考视频/参考音频地址');
  assert.ok(mv.includes('generate_audio') && mv.includes('"ratio"'), 'make_video 参数表必须有自动配音与画面比例');
  assert.ok(toolsSrc.includes('def set_video_sources('), 'tools 必须有 set_video_sources（参考图池·与 _VIDEO_SOURCE 同步）');

  // 引擎协议层：官方推荐的 request body 直传（强校验）+ 三种互斥场景 + 诚实校验（不支持/超张数/只给音频当场拦）
  assert.ok(videoSrc.includes('def seedance_caps('), 'video 必须按模型系列认能力（2.5=30s/2.0=15s/1.5/1.0，参考素材仅 2.x）');
  assert.ok(videoSrc.includes('def validate_reference_inputs('), 'video 必须有参考素材诚实校验（绝不带病发出去吃 400）');
  assert.ok(videoSrc.includes('def build_task_content('), 'video 必须有 content 数组纯函数（首帧/参考图/视频/音频各就各位）');
  assert.ok(!videoSrc.includes('--resolution {resolution}'), '参数不再混进提示词后缀（官方推荐 body 直传·提示词干净）');
  assert.ok(/body\["generate_audio"\]/.test(videoSrc), '自动配音 generate_audio 走 request body（仅 2.x/1.5pro 支持）');
});

test('模块C·共享库②：注入合并·来源水印·指纹去重(私有优先)·未传 sharedKey 逐字零回归（真实 buildKnowledgeBlock）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-cshared2-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-cshared2b-'));
  try {
    const kb = new KnowledgeStore(dir);
    const query = '退换货政策是怎样的';
    kb.create(SHARED_KB_KEY, { title: '退换货政策', content: '退换货政策：七天无理由退换货，运费卖家承担。' });
    kb.create('alice', { title: '我的退换货备注', content: '退换货政策方面客户更在意时效与上门取件。' });

    // 订阅态（传 sharedKey）→ 合并「专属 + 共享」，共享条目带水印。
    const blk = await buildKnowledgeBlock(kb, undefined, 'alice', query, [], SHARED_KB_KEY);
    assert.ok(blk.includes('退换货政策'), '应注入共享库标准资料');
    assert.ok(blk.includes('我的退换货备注'), '应注入用户专属资料');
    assert.ok(blk.includes('来自共享标准库'), '共享库条目带「来自共享标准库」水印');

    // 退订态（不传 sharedKey）→ 单库快速路径：绝不含共享条目，且与「省略 extraKeys」逐字一致（零回归）。
    const omit = await buildKnowledgeBlock(kb, undefined, 'alice', query);
    const noShare = await buildKnowledgeBlock(kb, undefined, 'alice', query, []);
    assert.equal(omit, noShare, '未传 sharedKey 与省略 extraKeys 结果逐字一致（零回归）');
    assert.ok(!omit.includes('来自共享标准库'), '退订（不传 sharedKey）绝不注入共享库');
    assert.ok(omit.includes('我的退换货备注'), '退订仍正常注入用户专属资料');

    // 指纹去重·私有优先：同一条资料同时在私有与共享 → 只注入一份，且按私有渲染（不带共享水印）。
    //   标题用「不出现在正文里」的词（正文另含检索命中的 3-gram），便于按标题精确计数判去重份数。
    const kb2 = new KnowledgeStore(dir2);
    const SAME = { title: '标准报价单', content: '统一价格表：A 款 99 元、B 款 199 元、C 款 299 元，全国一价不议价。' };
    kb2.create('bob', SAME);
    kb2.create(SHARED_KB_KEY, SAME);
    const blk2 = await buildKnowledgeBlock(kb2, undefined, 'bob', '统一价格表是多少钱', [], SHARED_KB_KEY);
    assert.equal(blk2.split('标准报价单').length - 1, 1, '私有与共享完全相同 → 指纹去重只注入一份（按标题计数）');
    assert.ok(!blk2.includes('来自共享标准库'), '去重时私有副本先入选 → 保留私有渲染、不带共享水印');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

// —— 源码门禁·「语音识别」模型可选中 + 本机/云端可切换（用户 2026-07-08 截图：语音识别模型点不中；且要像向量那样能自选本机/云端）——
//    根因（选不中）：新增 asr 用途时，ModelManager 的 pick()/isActive() 那道「角色族」判断（coding|image|video|voice|music|embedding）漏了 asr——
//      模型渲染出来了，但点击 pick 落不进任一分支＝没反应，isActive 也永远 false＝勾不亮。补上 asr 即修好（同一道判断喂 pick 与 isActive 两处）。
//    本机/云端切换：仿向量的「内置本地」卡做一张「本机免费语音识别（SenseVoice）」可点选卡——没配云端(!roles.asr)即本机使用中、配了云端点它切回本机；
//      但**如实**：本地是否真可用取自 /api/media/capabilities 的 canTranscribe（纯云端部署没装本地多模态包时为 false），false 就不摆这张死卡、改如实提示配云端。
//    这两条改坏任一＝语音识别又点不中 / 又摆出配了也是死的本机选项，故钉死。
test('源码门禁·语音识别模型可选中且本机/云端可切换（用户 2026-07-08·选不中根因＝pick/isActive 角色族漏 asr；本机档如实取 canTranscribe 不摆死选项）', () => {
  const mm = fs
    .readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // 读写使用同一 Purpose 类型。语音识别必须既能传到 setRole，也能从 roles 回显。
  const filter = fs.readFileSync(new URL('../../frontend/src/utils/modelFilter.ts', import.meta.url), 'utf8');
  assert.match(filter, /export type Purpose = UsageRole/);
  assert.match(filter, /import \{ modelPurposes, .*type UsageRole \} from '\.\/modelkinds'/);
  assert.equal(modelFitsRole('doubao-seed-asr-2.0', 'openai-compatible', 'asr'), true);
  assert.equal(modelFitsRole('doubao-seed-asr-2.0', 'openai-compatible', 'voice'), false);
  assert.match(mm, /async function pick\(row: ModelRow, t: Purpose\)[^]*?if \(t === 'chat'\)[^]*?await setRole\(t, same \? null : providerId, same \? null : model\)/);
  assert.match(mm, /function isActive\(providerId: string, model: string, t: Purpose\)[^]*?const r = roles\.value\[t\][^]*?r\?\.providerId === providerId && r\?\.model === model/);
  // ② 本机免费识别是一张可点选卡：点它清掉云端指派＝麦克风改用本机 SenseVoice（和向量切回本地同一条路 setRole(role,null,null)）。
  assert.ok(
    /async function pickLocalAsr\(\)\s*\{[\s\S]{0,140}?setRole\('asr', null, null\)/.test(mm),
    'pickLocalAsr 必须把 asr 用途清空（切回本机免费识别）——与 pickLocalEmbedding 同一套「切回本地」交互',
  );
  // ③ 模板里这张本机卡：picked 态跟随 !roles.asr（没配云端就是本机使用中）、点击走 pickLocalAsr、写明是本机 SenseVoice。
  assert.ok(/asrLocalReady === true/.test(mm), '本机语音识别卡必须以 asrLocalReady===true 为前提渲染（本地真可用才给这个选项）');
  assert.ok(/picked: !roles\.asr/.test(mm), '本机语音识别卡的「使用中」高亮必须跟随 !roles.asr（没配云端＝本机使用中·与向量内置本地同款）');
  assert.ok(/@click="pickLocalAsr"/.test(mm), '本机语音识别卡必须点击即切回本机（@click=pickLocalAsr）');
  assert.ok(/本机免费语音识别（SenseVoice）/.test(mm), '本机语音识别卡必须写明是「本机免费语音识别（SenseVoice）」');
  // ④ 诚实：本地是否可用不能拍脑袋写死，必须取自媒体能力探测 canTranscribe（纯云端没装本地多模态包时 false→不摆这张死卡）。
  assert.ok(
    /import \{ getMediaCapabilities \} from '\.\.\/api\/media'/.test(mm),
    '必须复用 getMediaCapabilities 探测本地语音能力（别自己另写一套探活）',
  );
  assert.ok(
    /asrLocalReady\.value = !!caps\.canTranscribe/.test(mm),
    '本机语音识别是否可用必须取自 capabilities.canTranscribe（本地在跑或能自动拉起才算可用）——绝不写死成永远可用',
  );
  // ⑤ 后端确实收 asr 这一路用途（前端 pick 落库靠它，漏了会被 400 挡回＝还是选不中）。
  const routes = fs.readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/VALID_ROLES\s*=\s*\[[^\]]*'asr'[^\]]*\]/.test(routes), '后端 /api/models/roles 的 VALID_ROLES 必须含 asr（前端点选语音识别模型才存得进、不被 400）');
});

// —— 模型面板·「语音合成」也能选本地（用户 2026-07-08「语音合成模型也要可以选择本地的…可以选择本地的前提是本地有，本地没有就无法选」）——
//    与 asr/向量不同：语音的缺省兜底是**浏览器嗓音**、不是本地，故"清空角色"无法区分"要浏览器"与"要本地 TTS"——
//    需一个显式「本地」哨兵(LOCAL_ROLE_PROVIDER='local')把 voice 钉到本地包。resolveRole 对它必返回 undefined
//    （providers 里没有 id='local' 的真服务商），isLocalRole 据此为真；朗读(/tts)按 isLocalRole 走本机 Kokoro，
//    而 make_speech（对话里"念出来"生成可下载音频·引擎侧不做本地）在选本地时如实不暴露（resolveSpeechGen 返 null）。
test('模型面板·语音合成选本地：ModelStore 哨兵 isLocalRole 真跑（setRole voice→local·isLocalRole 真·resolveRole 返 undefined·真云端/未指派/别的用途均为假）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-voice-local-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // 未指派任何语音用途 → 非本地。
    assert.equal(models.isLocalRole('wang', 'voice'), false, '未指派语音用途时 isLocalRole 应为 false');
    // 钉到本地哨兵（前端「本地语音合成」卡点选走这条：setRole('voice','local','本地语音合成')）。
    models.setRole('wang', 'voice', LOCAL_ROLE_PROVIDER, '本地语音合成');
    assert.equal(models.isLocalRole('wang', 'voice'), true, '钉到本地哨兵后 isLocalRole 应为 true');
    // resolveRole 对本地哨兵必返回 undefined（providers 里没有真服务商 id='local'）——上层据此走本地、绝不误判"已配云端"。
    assert.equal(models.resolveRole('wang', 'voice'), undefined, '本地哨兵在 resolveRole 里找不到真服务商 → 必 undefined（供 resolveSpeechGen 返 null、朗读改走本机）');
    // 换成真云端语音模型 → 不再是本地。
    const p = models.upsertProvider('wang', { type: 'openai-compatible', name: 'MiniMax', baseURL: 'https://api.minimaxi.com/v1', models: ['speech-2.6-hd'], apiKey: 'KEY-MM' });
    models.setRole('wang', 'voice', p.id, 'speech-2.6-hd');
    assert.equal(models.isLocalRole('wang', 'voice'), false, '指派真云端语音模型后 isLocalRole 应为 false');
    assert.ok(models.resolveRole('wang', 'voice'), '真云端语音模型 resolveRole 应命中');
    // 哨兵按 role 隔离：voice 设了本地绝不牵连 asr。
    assert.equal(models.isLocalRole('wang', 'asr'), false, 'isLocalRole 按 role 隔离：voice 设本地不牵连 asr');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 后端接线闸·语音用途钉本地时，朗读/状态/音色三口都改走本机 Kokoro、且云端语音扫描被抑制（否则会拿别家语音模型顶上·或误报"没配"）——
test('后端接线·语音合成本地：resolveSpeechGen 遇本地哨兵返 null·/tts 与 /tts/status 与 /tts/voices 三口都按 isLocalRole 走本机', () => {
  const routes = readChatFamilySrc();
  // 本地音色禁用云端自动匹配由 unit/media-routing.test.ts 注入本地选择和可用的云端服务商验证。
  // ② /tts 朗读：钉本地时走 localTtsSpeak（本机合成），没就位回 {noModel:true} 让前端退浏览器嗓音（与"无云端语音模型"同一优雅降级）。
  assert.ok(
    /isLocalRole\(a\.workspaceKey, 'voice'\)\)\s*\{[\s\S]{0,260}?return respondLocal\(res, text, voice, true\)/.test(routes) &&
      /function respondLocal\([\s\S]{0,340}?await localTtsSpeak\(text, voice,/.test(routes),
    '/tts 必须在钉本地时走 localTtsSpeak（本机 Kokoro 合成朗读）',
  );
  // ③ /tts/status：钉本地时如实回 { local:true, model:'本地语音合成' }（据 localTtsStatus 判 configured）——免得面板说"没配"却出本地声。
  assert.ok(
    /isLocalRole\(a\.workspaceKey, 'voice'\)\)\s*\{[\s\S]{0,220}?localTtsStatus\(\)[\s\S]{0,160}?local:\s*true/.test(routes),
    '/tts/status 必须在钉本地时如实报本地（local:true·configured 取自 localTtsStatus）',
  );
  // ④ /tts/voices：钉本地时列本机内置/克隆音色（source:'local'），与「本地语音合成」朗读档同源。
  assert.ok(
    /isLocalRole\(a\.workspaceKey, 'voice'\)\)\s*\{[\s\S]{0,480}?source:\s*'local'/.test(routes),
    "/tts/voices 必须在钉本地时列本机音色（source:'local'）",
  );
});

// —— 前端源码闸·模型页「语音合成」分页给出「本地语音合成」可点选卡，如实门控（本地有才给·本地没有就无法选）——
test('源码门禁·语音合成模型页可选本地（用户 2026-07-08·卡以 ttsLocalReady 真可用为前提·pickLocalVoice 钉/取消本地哨兵·如实探本机 TTS 状态·make_speech 局限如实告知）', () => {
  const mm = fs
    .readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // ① 探本机语音合成是否可用：取自 /api/chat/tts/local/status 的 modelLoaded||startable（就位或能自动拉起才算可用）——绝不写死永远可用。
  assert.ok(/tts\/local\/status/.test(mm), '必须探 /api/chat/tts/local/status 判本机语音合成能否用（别自己另写探活）');
  assert.ok(
    /ttsLocalReady\.value = !!\(st\?\.modelLoaded \|\| st\?\.startable\)/.test(mm),
    '本机语音合成是否可用必须取自本地状态 modelLoaded||startable——绝不写死',
  );
  // ② 卡以 ttsLocalReady===true 为渲染前提（本地真有才给这个选项·本地没有就无法选，符合用户原话）。
  assert.ok(/ttsLocalReady === true/.test(mm), '本地语音合成卡必须以 ttsLocalReady===true 为前提渲染（本地真可用才给·没有就不摆死卡）');
  assert.ok(/ttsLocalReady === false/.test(mm), '本地不可用（false）时须如实提示改配云端语音合成，而非摆一个死选项');
  // ③ 语音用「显式本地哨兵」而非"清空即本地"（因语音缺省兜底是浏览器嗓音、非本地）：pickLocalVoice 钉 setRole('voice','local',...)，再点即取消。
  assert.ok(
    /async function pickLocalVoice\(\)\s*\{[\s\S]{0,220}?setRole\('voice', 'local', '本地语音合成'\)/.test(mm),
    "pickLocalVoice 必须用显式本地哨兵 setRole('voice','local','本地语音合成')（语音缺省兜底是浏览器嗓音、不能像 asr 那样清空即本地）",
  );
  assert.ok(
    /roles\.value\.voice\?\.providerId === 'local'[\s\S]{0,80}?setRole\('voice', null, null\)/.test(mm),
    'pickLocalVoice 再点一次（已是本地）须取消回未指派（朗读退回浏览器嗓音）——与云端模型点选/取消同一手感',
  );
  // ④ 卡的「使用中」高亮跟随 roles.voice?.providerId==='local'、点击走 pickLocalVoice、写明是本机 Kokoro。
  assert.ok(/picked: roles\.voice\?\.providerId === 'local'/.test(mm), '本地语音合成卡「使用中」高亮必须跟随 roles.voice?.providerId==="local"');
  assert.ok(/@click="pickLocalVoice"/.test(mm), '本地语音合成卡必须点击即切换本地（@click=pickLocalVoice）');
  assert.ok(/本机语音合成（Kokoro）/.test(mm), '本地语音合成卡必须写明是「本机语音合成（Kokoro）」');
  // ⑤ 诚实告知局限：选本地时对话里"念出来"生成可下载音频（make_speech·引擎侧不做本地）暂不可用——别让用户以为选了本地啥都能干。
  assert.ok(
    /念出来[\s\S]{0,80}?可下载[\s\S]{0,80}?暂不可用/.test(mm),
    '本地语音合成卡必须如实说明：对话里「念出来」生成可下载音频用的是云端语音大模型、选本地时该项暂不可用（本地这档服务于「朗读」）',
  );
});

// —— 后端接线·/api/chat/asr 两条识别结果（云端 + 本机）都必须过一遍幻觉过滤，绝不把口水词回填 ——
//    单点真相：/asr 是麦克风音频的唯一收口，云端(runEngineAsr)与本机(localTranscribeBytes)都从这里出结果，
//    过滤只在这一处、覆盖两路（DRY）。此闸钉死「两路都调 cleanAsrText」，防哪天改回原样把幻觉又放出去。
test('后端接线·麦克风 /asr 云端与本机识别结果都经 cleanAsrText 过滤（静音幻觉绝不上屏·用户 2026-07-08）', () => {
  const routes = readChatFamilySrc();
  assert.ok(
    /import \{ cleanAsrText \} from '\.\/asr-hallucination\.js'/.test(routes),
    'routes.ts 必须从 asr-hallucination 引入 cleanAsrText',
  );
  // ① 云端识别结果必须过滤：const text = cleanAsrText(data?.text || '')
  assert.ok(
    /const text = cleanAsrText\(data\?\.text \|\| ''\)/.test(routes),
    '/asr 云端分支必须用 cleanAsrText 过滤 data.text（只吐口水词/纯标点就当没听清、回空串）',
  );
  // ② 本机识别结果必须过滤：text: cleanAsrText(out.text || '')
  assert.ok(
    /text: cleanAsrText\(out\.text \|\| ''\)/.test(routes),
    '/asr 本机分支必须用 cleanAsrText 过滤 out.text（本机 SenseVoice 的静音幻觉同样不上屏）',
  );
});

// —— 后端接线·选了云端语音识别就「只走云端」：本机语音识别一步都不碰（不预热、不兜底），免得白占内存/并发排队 ——
//    用户 2026-07-08：他明明选了云模型，本机模型却还是被启动、占电脑内存；且几百人并发时挤本机会排队很慢。
//    根因＝麦克风这路无脑先把本机拉起来预热+兜底（连 transcribeBytes 内部都会 ensureAsrUp）。
//    根治：/asr/prewarm 与 /asr 都先看「有没有配云端语音识别」——配了就绝不调 localEnsureAsrUp/localTranscribeBytes，本机连热身都不做。
test('后端接线·选云端语音识别即只走云端·绝不唤醒本机（prewarm 不预热本机、/asr 不兜底本机·用户 2026-07-08「选了云模型本机为何还启动」）', () => {
  const routes = readChatFamilySrc();
  // ① 预热：只有「没配云端识别」才预热本机——if (!resolveAsrGen(...)) { void localEnsureAsrUp() }
  assert.ok(
    /if \(!resolveAsrGen\(store, a\.workspaceKey\)\)\s*\{\s*void localEnsureAsrUp\(\)/.test(routes),
    '/asr/prewarm 必须只在没配云端识别时才 localEnsureAsrUp（选了云端就绝不预热本机、不占内存）',
  );
  // ② /asr 云端块：出字→return；真报错→502；没人声/口水词→回空串——三条分支都在云端块内了结，绝不落本机。
  assert.ok(
    /res\.status\(502\)\.json\(\{ error: `云端语音识别未成功：\$\{error\}` \}\)/.test(routes),
    '/asr 云端识别真报错时必须 502 如实上浮（绝不偷偷把本机拉起来顶上）',
  );
  assert.ok(
    /res\.json\(\{ text: '', engine: 'cloud' \}\)/.test(routes),
    '/asr 云端识别没人声/被判口水词时必须回空串当没听清（继续录下一段，仍不落本机）',
  );
  // ③ 结构保证：本机兜底(localEnsureAsrUp)必须排在云端解析(asrGen)之后——只有 asrGen 为空才可能执行到。
  const asrRoute = routes.slice(routes.indexOf("r.post('/asr'"), routes.indexOf("r.post('/asr/prewarm'"));
  const cloudIdx = asrRoute.indexOf('const asrGen = resolveAsrGen');
  const localIdx = asrRoute.indexOf('localEnsureAsrUp');
  assert.ok(
    cloudIdx >= 0 && localIdx > cloudIdx,
    '/asr 里本机兜底(localEnsureAsrUp)必须在云端解析(asrGen)之后（结构上保证配了云端就不会走到本机）',
  );
  // ④ 旧的「云端失败拼进本机错误话术」的 cloudErr 变量已彻底删除（还残留就说明云→本兜底老逻辑没清干净）。
  assert.ok(!/cloudErr/.test(asrRoute), '/asr 不应再有 cloudErr（云端与本机彻底分家：选云端只云端、没配云端才本机）');
});

test('模块E·品牌风格④(routes)：GET/PUT/重置/上传 LOGO 真跑整条链 + customized 标记 + 缺数据400 + 非PNG回warning仍存 + 无权限403 + 无media503', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-brand-route-'));
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-brand-media-'));
  try {
    const store = new MemoryStore(dir);
    const media = new MediaStore(mediaDir);
    const router = createMemoryRouter(store, media);
    const user = { username: 'u', profileDir: 'u-prof', workspaceKey: 'ws', role: 'user', permissions: { memory: true } };
    const noPerm = { username: 'c', profileDir: 'c-prof', workspaceKey: 'cw', role: 'user', permissions: {} };

    // GET 默认：customized=false（还没定制过 → 选择性导出不该列出「品牌风格」）。
    const rGet = mockRes(user);
    runRoute(router, 'get', '/brand-style', {}, rGet);
    assert.equal(rGet.statusCode, 200);
    assert.equal((rGet.body as { style: { enabled: boolean } }).style.enabled, false);
    assert.equal((rGet.body as { customized: boolean }).customized, false, '默认未定制 → customized=false');

    // PUT 部分更新（body 即补丁）。
    const rPut = mockRes(user);
    runRoute(router, 'put', '/brand-style', { body: { enabled: true, tone: '专业稳重' } }, rPut);
    assert.equal(rPut.statusCode, 200);
    const put1 = rPut.body as { style: { enabled: boolean; tone?: string } };
    assert.equal(put1.style.enabled, true);
    assert.equal(put1.style.tone, '专业稳重');
    assert.equal(store.getBrandStyle('ws').enabled, true, 'PUT 已落盘');

    // 定制过之后再 GET → customized=true（选择性导出此时该列出「品牌风格」）。
    const rGet2 = mockRes(user);
    runRoute(router, 'get', '/brand-style', {}, rGet2);
    assert.equal((rGet2.body as { customized: boolean }).customized, true, 'PUT 后已定制 → customized=true');

    // PUT body.style 整体形态：部分更新不影响其它字段。
    const rPut2 = mockRes(user);
    runRoute(router, 'put', '/brand-style', { body: { style: { voice: '亲切' } } }, rPut2);
    const put2 = rPut2.body as { style: { enabled: boolean; voice?: string } };
    assert.equal(put2.style.voice, '亲切');
    assert.equal(put2.style.enabled, true, '部分更新不影响 enabled');

    // 上传 LOGO（透明 PNG）→ 200 无 warning、logos +1、同源 URL。
    const pngB64 = brandTestPng(6).toString('base64');
    const rLogo = mockRes(user);
    runRoute(router, 'post', '/brand-style/logo', { body: { dataUrl: `data:image/png;base64,${pngB64}`, name: 'logo.png', scene: '页眉' } }, rLogo);
    assert.equal(rLogo.statusCode, 200);
    const logoBody = rLogo.body as { ok: boolean; warning?: string; style: { logos: Array<{ url: string; scene?: string }> } };
    assert.equal(logoBody.ok, true);
    assert.equal(logoBody.style.logos.length, 1);
    assert.ok(logoBody.style.logos[0].url.startsWith('/api/media/'), 'LOGO 落盘返回同源 URL');
    assert.equal(logoBody.style.logos[0].scene, '页眉');
    assert.ok(!logoBody.warning, '透明 PNG 无提醒');

    // 上传 LOGO（非 PNG）→ 200 有 warning、仍照常保存。
    const notPng = Buffer.from('this is definitely not a png file, just bytes 1234567890');
    const rLogo2 = mockRes(user);
    runRoute(router, 'post', '/brand-style/logo', { body: { dataUrl: `data:image/jpeg;base64,${notPng.toString('base64')}` } }, rLogo2);
    assert.equal(rLogo2.statusCode, 200);
    const logo2 = rLogo2.body as { warning?: string; style: { logos: unknown[] } };
    assert.ok(logo2.warning, '非 PNG → 温和提醒');
    assert.equal(logo2.style.logos.length, 2, '提醒但仍照常保存');

    // 缺数据 → 400。
    const rLogoBad = mockRes(user);
    runRoute(router, 'post', '/brand-style/logo', { body: {} }, rLogoBad);
    assert.equal(rLogoBad.statusCode, 400);

    // 重置 → 默认 + 清掉 logos。
    const rReset = mockRes(user);
    runRoute(router, 'put', '/brand-style', { body: { reset: true } }, rReset);
    assert.equal(rReset.statusCode, 200);
    const reset = rReset.body as { style: { enabled: boolean; logos: unknown[] } };
    assert.equal(reset.style.enabled, false);
    assert.equal(reset.style.logos.length, 0, '重置清掉 LOGO');

    // 重置回出厂默认后再 GET → customized 回到 false（清掉落盘 brandStyle，不再列入选择性导出）。
    const rGet3 = mockRes(user);
    runRoute(router, 'get', '/brand-style', {}, rGet3);
    assert.equal((rGet3.body as { customized: boolean }).customized, false, '重置后 → customized=false');

    // 无 memory 权限 → 403。
    const r403 = mockRes(noPerm);
    runRoute(router, 'get', '/brand-style', {}, r403);
    assert.equal(r403.statusCode, 403);

    // 无 media 注入 → 上传 503（其余记忆能力不受影响）。
    const routerNoMedia = createMemoryRouter(store);
    const r503 = mockRes(user);
    runRoute(routerNoMedia, 'post', '/brand-style/logo', { body: { dataUrl: `data:image/png;base64,${pngB64}` } }, r503);
    assert.equal(r503.statusCode, 503);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
});

test('模块E·品牌风格⑤(下发口径)：resolveBrandStyle 主题关+水印关→null（零回归）/ 主题开→同名字段+标准LOGO字节 / 仅水印→带水印不带LOGO / 无media不带LOGO', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-brand-downlink-'));
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-brand-downlink-media-'));
  try {
    const store = new MemoryStore(dir);
    const media = new MediaStore(mediaDir);
    const ws = 'ws';

    // ① 主题关 + 水印关（出厂默认）→ null：引擎 set_brand_style(None)，各生成器逐字节零回归。
    assert.equal(resolveBrandStyle(store, media, ws), null, '默认（主题关+水印关）→ 不下发');

    // ② 主题开（无 LOGO）→ 按引擎 brandstyle.py 同名字段直传，且无 logoB64（没上传过 LOGO）。
    store.setBrandStyle(ws, { enabled: true });
    const on = resolveBrandStyle(store, media, ws)!;
    assert.ok(on, '主题开 → 下发对象');
    assert.equal(on.enabled, true);
    assert.ok(Array.isArray(on.forbidden) && (on.forbidden as string[]).length === 4, 'forbidden[] 同名直传（4 条默认禁用项）');
    assert.equal(on.shape, '圆角克制、留白充足、线性图标', 'shape 同名直传');
    assert.ok(on.colors && on.fonts, 'colors/fonts 一并下发');
    assert.ok('sourceWatermark' in on, 'sourceWatermark 一并下发');
    assert.ok(!('logoB64' in on), '未上传 LOGO → 不带 logoB64');

    // ③ 主题开 + 上传标准 LOGO → 带 logoB64，且能解回原始字节（引擎解码后接既有 LOGO 通道）。
    const png = brandTestPng(6);
    const router = createMemoryRouter(store, media);
    const rLogo = mockRes({ username: 'u', profileDir: 'u-prof', workspaceKey: ws, role: 'user', permissions: { memory: true } });
    runRoute(router, 'post', '/brand-style/logo', { body: { dataUrl: `data:image/png;base64,${png.toString('base64')}`, name: 'logo.png' } }, rLogo);
    assert.equal(rLogo.statusCode, 200, 'LOGO 上传成功');
    const withLogo = resolveBrandStyle(store, media, ws)!;
    assert.ok(typeof withLogo.logoB64 === 'string' && (withLogo.logoB64 as string).length > 0, '主题开+有 LOGO → 带 logoB64');
    assert.ok(Buffer.from(withLogo.logoB64 as string, 'base64').equals(png), 'logoB64 解回原始 LOGO 字节（无损）');

    // ④ 无 media 注入 → 即便有 LOGO 也不带 logoB64（其余字段照常下发，绝不阻断）。
    const noMedia = resolveBrandStyle(store, undefined, ws)!;
    assert.ok(noMedia, '无 media 仍下发品牌字段');
    assert.ok(!('logoB64' in noMedia), '无 media → 不带 logoB64');

    // ⑤ 仅水印（主题关、来源水印开）→ 下发对象（enabled:false）、带水印、绝不带 LOGO（水印不需要 LOGO）。
    const ws2 = 'ws-wm';
    store.setBrandStyle(ws2, { enabled: false, sourceWatermark: { enabled: true, text: '来源：OwlAgent' } });
    const wmOnly = resolveBrandStyle(store, media, ws2)!;
    assert.ok(wmOnly, '仅水印开 → 仍下发（让水印单独生效）');
    assert.equal(wmOnly.enabled, false, '主题仍关');
    assert.equal((wmOnly.sourceWatermark as { enabled?: boolean }).enabled, true, '水印开');
    assert.ok(!('logoB64' in wmOnly), '仅水印 → 不带 LOGO');

    // ⑥ 水印开了但文字为空 → 视同关（主题也关）→ null（与引擎 watermark() 需文字非空同口径）。
    const ws3 = 'ws-wm-empty';
    store.setBrandStyle(ws3, { enabled: false, sourceWatermark: { enabled: true, text: '   ' } });
    assert.equal(resolveBrandStyle(store, media, ws3), null, '水印开但文字空 → 视同未开 → 不下发');

    // ⑦ ★回归钉死（用户真机：6.26MB 的品牌 LOGO 海报上不显示）：>3MB 但 <16MB 的高清 LOGO **必须**照常下发 logoB64。
    //   旧口径把 >3MB 一律丢弃 → 引擎收不到 LOGO → 静默不叠加；现按 MAX_BRAND_LOGO_BYTES(16MB) 收口，高清 LOGO 不再被丢。
    const ws4 = 'ws-big-logo';
    store.setBrandStyle(ws4, { enabled: true });
    const bigPng = brandTestPngSized(4 * 1024 * 1024, 6); // 4MB：旧 3MB 上限会丢、新 16MB 上限保留
    assert.ok(bigPng.length > 3_000_000 && bigPng.length < MAX_BRAND_LOGO_BYTES, '构造：>3MB 且 <16MB');
    const rBig = mockRes({ username: 'u2', profileDir: 'u2-prof', workspaceKey: ws4, role: 'user', permissions: { memory: true } });
    runRoute(router, 'post', '/brand-style/logo', { body: { dataUrl: `data:image/png;base64,${bigPng.toString('base64')}`, name: 'big.png' } }, rBig);
    assert.equal(rBig.statusCode, 200, '4MB LOGO 上传成功（上传口从不因大小拦截）');
    const withBig = resolveBrandStyle(store, media, ws4)!;
    assert.ok(typeof withBig.logoB64 === 'string' && (withBig.logoB64 as string).length > 0, '★>3MB LOGO 现照常下发 logoB64（不再被 3MB 旧上限静默丢弃）');
    assert.ok(Buffer.from(withBig.logoB64 as string, 'base64').equals(bigPng), '大 LOGO 的 logoB64 解回原始字节（无损）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
});

// ===================== LOGO 通道·resolveLogo「只认本条」 =====================
// 「本条用户消息随手带的图＝本次的 LOGO」是 §7.3 语义。原先本条没带图会回溯历史旧图当 LOGO，
// 那张旧图先占掉 LOGO 位、反把自动合成的品牌标准 LOGO 挤掉——海报只套品牌色却一张都没放 LOGO
// （用户 2026-07-05 真机：老对话设计几十张海报都没 LOGO、新开对话就有）。改为只评估最新一条用户消息、
// 本条没带图就当本次没提供、绝不回溯，从源头堵死。以下钉死该「只认本条」不变量。
test('LOGO 通道·resolveLogo 只认本条（最新一条）用户消息的图：老对话里早先传的图绝不再顶掉品牌标准 LOGO（用户真机·海报缺 LOGO 病根）', () => {
  const smallData = 'data:image/png;base64,' + 'A'.repeat(200);
  const r1 = resolveLogo([{ role: 'user', images: [smallData] }], undefined);
  assert.ok(r1 && r1.mime === 'image/png' && r1.b64 === 'A'.repeat(200), '本条自带图 → 解析为本次 LOGO');
  const r2 = resolveLogo([{ role: 'user', images: [smallData] }, { role: 'assistant' }, { role: 'user' }], undefined);
  assert.equal(r2, null, '本条没带图就不回溯历史旧图当 LOGO——品牌标准 LOGO 才能照常自动合成');
  const r3 = resolveLogo([{ role: 'user', images: [smallData] }, { role: 'user' }, { role: 'assistant', images: [smallData] }], undefined);
  assert.equal(r3, null, '最新一条用户消息纯文字＝本次没提供 LOGO（助手图不参与）');
  const r4 = resolveLogo([{ role: 'user', images: ['https://example.com/x.png'] }], undefined);
  assert.equal(r4, null, '本条首图无法解析 → 不下发 LOGO');
});

// ============ 接口服务（/api/v1 OpenAI 兼容）payload 补齐·与其它四路同口径：品牌 LOGO + 媒体生成（图/视频/音乐/语音）============
// 病根（与 expert 同类·顺"同一件事·多入口口径要一致"这条线摸出）：对外接口服务此前 payload 只有「文本答复」四件套（人设/技能/记忆/工具），
//   而网页对话 / 定时任务 / 官方网关 / 个人微信**四条路都带**了 brandStyle（设计类出稿自动放 LOGO）与 imageGen/videoGen/musicGen/speechGen
//   （生图/生视频/生音乐/生语音的模型配置）——接口服务这第 5 条路全漏。更矛盾的是 #437 已给接口服务接了"文件交付"（工具产出的图/视频落媒体库回传），
//   却没接"媒体生成"，等于交付管道通了、上游根本不产媒体，那段文件交付形同虚设。
// 定盘：接口服务 payload 补上 brandStyle=resolveBrandStyle(memory,media,username)（memory 为可选依赖→有才算，缺则 null 不下发·零回归）
//   与 imageGen/videoGen/musicGen/speechGen=build*Gen(modelStore,username)，与其它四路**共用同一份** resolveBrandStyle / build*Gen（同一逻辑只留一处）。
//   接口服务早已拿到 modelStore/memory/media（bootstrap 现成传入），故纯在本文件补齐、无需改 bootstrap 接线。安全红线一字未动（media 生成/品牌只是多调模型+叠 LOGO，绝不引入任何 allow_* 高危开关）。
test('接口服务·引擎 payload 与其它四路同口径补齐：品牌 LOGO brandStyle + 媒体生成 imageGen/videoGen/musicGen/speechGen（此前只有文本四件套·#437 接了文件交付却没接媒体生成）', () => {
  const api = fs.readFileSync(new URL('../src/apiservice/routes.ts', import.meta.url), 'utf8');
  // ① 从**共用**小模块导入品牌下发口径 + 四个媒体生成构造器（与网页/定时/官方网关/个人微信共用同一份·绝不各写各的）
  assert.match(api, /import\s*\{\s*resolveBrandStyle\s*\}\s*from\s*'\.\.\/chat\/brand-style\.js'/, '接口服务应从 chat/brand-style.js 导入 resolveBrandStyle（与全通道共用同一份下发口径·同一逻辑只留一处）');
  // ② payload 真的带上 brandStyle：memory 为可选依赖→有才现算、缺则 null 不下发（逐字节零回归）
  assert.match(api, /const\s+brandStyle\s*=\s*memory\s*\?\s*resolveBrandStyle\(memory,\s*media,\s*username\)\s*:\s*null/, '品牌配置必须按可选 memory 现算，缺省为 null');
  assert.match(api, /\n\s+brandStyle,\n\s+\.\.\.\(memory \? \{ docFormat, pptFormat, videoFormat \} : \{\}\),/, 'payload 必须复用同一份品牌配置，并带文档/PPT/视频格式');
  // ③ payload 带上四个媒体生成配置（与定时任务/网关同口径 build*Gen(modelStore, username)），补上 #437 文件交付的上游产媒体能力
  // ④ 安全红线一字未动：接口服务 payload 绝不因补齐媒体/品牌而引入任何高危开关（媒体生成/品牌只是多调模型+叠 LOGO）
  const apiPayload = api.slice(api.indexOf('const payload = {'), api.indexOf('const payload = {') + 900);
  assert.match(apiPayload, /\.\.\.mediaForTurn\(modelStore,\s*username\)\.generation\(\)/, '接口服务与定时任务复用一次解析的五类生成能力，字段与用户参数在 media-routing 中执行验证');
  assert.doesNotMatch(apiPayload, /allow_shell|allow_fs_write|allow_operate|allow_browser/, '接口服务 payload 绝不因补齐媒体/品牌引入高危开关（无人值守外部入口·安全红线不变）');
});

// —— 媒体下载安全闸·接线门禁（源码守卫，防悄悄回归到裸 static / 漏挂 cookie）——
test('媒体下载安全闸·接线门禁：guard 夹在 router 与 static 之间 + 公开模式 login 下发 httpOnly cookie + logout 清除（08#28）', () => {
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  const authRt = fs.readFileSync(new URL('../src/auth/routes.ts', import.meta.url), 'utf8');
  const guardSrc = fs.readFileSync(new URL('../src/media/guard.ts', import.meta.url), 'utf8');

  // ① bootstrap：顺序必须是 媒体路由 → 安全闸 → 静态托管（闸绝不能在 static 之后，否则形同虚设）。
  const iRouter = bootSrc.indexOf('createMediaRouter(mediaStore)');
  // 2026-09-17：闸多接了「账号名录」第三参（认本人别名目录），按调用开头认——顺序判据一个字不动
  const iGuard = bootSrc.indexOf('createMediaGuard(auth, mediaStore');
  const iStatic = bootSrc.indexOf('express.static(mediaStore.directory');
  assert.ok(iRouter >= 0 && iGuard >= 0 && iStatic >= 0, 'bootstrap 必须挂 createMediaGuard 且保留 router/static');
  assert.ok(iRouter < iGuard && iGuard < iStatic, '安全闸必须夹在媒体路由与 express.static 之间（顺序不可回退）');

  // ② guard 本体：白名单含媒体四类 + 录像（我的录像库要能播放/下载）、明确排除 transcripts/scratch；含公开模式属主分支；三种拒绝齐全。
  assert.ok(/SERVABLE_CATEGORIES[^;]*'images'[^;]*'audio'[^;]*'video'[^;]*'files'/.test(guardSrc), 'guard 白名单必须放行媒体四类');
  assert.ok(/SERVABLE_CATEGORIES[^;]*'recordings'/.test(guardSrc), 'guard 白名单必须放行 recordings（否则「我的录像」无法在浏览器里播放/下载）');
  assert.ok(
    !/SERVABLE_CATEGORIES[^;]*'transcripts'/.test(guardSrc) && !/SERVABLE_CATEGORIES[^;]*'scratch'/.test(guardSrc),
    'guard 白名单绝不能含 transcripts/scratch',
  );
  assert.ok(/if\s*\(auth\.publicMode\)/.test(guardSrc), 'guard 必须只在公开模式做属主校验');
  assert.ok(
    /\.status\(401\)/.test(guardSrc) && /\.status\(403\)/.test(guardSrc) && /\.status\(404\)/.test(guardSrc),
    'guard 必须具备 401/403/404 三种拒绝',
  );

  // ③ login：仅公开模式下发 httpOnly 媒体 cookie；logout 清除。
  assert.ok(
    /if\s*\(auth\.publicMode\)\s*\{[\s\S]*?res\.cookie\(MEDIA_SESSION_COOKIE/.test(authRt),
    'login 必须仅在公开模式 res.cookie 下发媒体 cookie',
  );
  // 2026-09-17：cookie 选项收口到 auth/media-cookie.ts 一份（登录下发与每次请求的同步续期共用）——判据随之改成
  //   「登录用的就是那份共用选项，且共用选项里 httpOnly 为真」，一个字没放松（两处都要满足才绿）。
  assert.ok(
    /res\.cookie\(MEDIA_SESSION_COOKIE, token, mediaCookieOptions\(req\)\)/.test(authRt)
      && /MEDIA_COOKIE_OPTIONS: CookieOptions = \{[^}]*httpOnly:\s*true/.test(fs.readFileSync(new URL('../src/auth/media-cookie.ts', import.meta.url), 'utf8')),
    '媒体 cookie 必须 httpOnly（防 XSS 窃取）',
  );
  assert.ok(/res\.clearCookie\(MEDIA_SESSION_COOKIE/.test(authRt), 'logout 必须清除媒体 cookie');
});

// —— 「我的录像」录像库（用户 2026-07-15：录制的每段都存进 OwlAgent 专属文件夹·可在应用内取用/剪辑/下载/删）——
//    录屏走 saveStream(category:'recordings', displayName) 落 <用户>/recordings/；listRecordings 列出（最新在前·带显示名/字节/时刻·不含旁车）；
//    recordings 纳入 resolve/delete 白名单（可播放·可删）+ 按用户目录属主隔离（别人列不到/删不了我的）；recordingsDir 给出磁盘位置。
//    非白名单 category 必须被 saveStream 拒绝（防把字节写进不可托管的目录）。
test('MediaStore 录像库：saveStream 存进 recordings 类目+写显示名旁车、listRecordings 最新在前、resolve/delete 认 recordings 且属主隔离', async () => {
  delete process.env.OWLAGENT_FILES_ROOT; // 用 appDataRoot/files 作根，结果可预期
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-rec-'));
  try {
    const store = new MediaStore(appRoot);

    // ① 存两段录像（category 强制 recordings + 人话显示名）——URL 落 recordings 段、.name 旁车写显示名（绝不被 MIME 改判成 video）
    const a = await store.saveStream('u-me', Readable.from(Buffer.from('rec-one-bytes')), {
      name: 'rec.webm', mime: 'video/webm', category: 'recordings', displayName: '屏幕录制 A.webm',
    });
    assert.equal(a.category, 'recordings', 'saveStream 传 category:recordings 必须落 recordings 类目（不被 video/* MIME 改判）');
    assert.match(a.url, /^\/api\/media\/u-me\/recordings\/.+\.webm$/, '录像 URL 必须在 recordings 段');
    assert.ok(fs.existsSync(a.diskPath + '.name'), '录像必须写「显示名」旁车');
    assert.equal(fs.readFileSync(a.diskPath + '.name', 'utf8'), '屏幕录制 A.webm', '旁车内容＝传入的显示名');
    await new Promise((r) => setTimeout(r, 8)); // 拉开 mtime，验「最新在前」
    const b = await store.saveStream('u-me', Readable.from(Buffer.from('rec-two-bytes-longer')), {
      name: 'rec.webm', mime: 'video/webm', category: 'recordings', displayName: '屏幕录制 B.webm',
    });

    // ② listRecordings：两段都在、最新（B）在前、带显示名/字节/时刻；绝不把 .name 旁车当成一段列出来
    const list = store.listRecordings('u-me');
    assert.equal(list.length, 2, 'listRecordings 应列出两段录像（旁车不计入）');
    assert.equal(list[0].url, b.url, '最新录制的应排在最前');
    assert.equal(list[0].name, '屏幕录制 B.webm', '列表项显示名＝旁车名');
    assert.equal(list[1].name, '屏幕录制 A.webm');
    assert.ok(list[0].bytes > 0 && list[0].savedAt > 0, '列表项应带真实字节数与保存时刻');

    // ③ 别的用户列不到我的（按用户目录隔离）
    assert.equal(store.listRecordings('u-other').length, 0, '别的用户目录下没有我的录像');

    // ④ recordings 纳入 resolve/delete 白名单：能反解、能删；属主隔离（别人删不了我的）
    assert.ok(store.resolveByUrl('u-me', a.url), 'resolveByUrl 必须认 recordings 类目');
    assert.equal(store.deleteByUrl('u-other', a.url).ok, false, '越权删他人录像必须 ok:false');
    assert.ok(fs.existsSync(a.diskPath), '越权尝试后录像仍在');
    assert.deepEqual(store.deleteByUrl('u-me', a.url), { ok: true, deleted: true }, '本人删录像成功');
    assert.ok(!fs.existsSync(a.diskPath) && !fs.existsSync(a.diskPath + '.name'), '录像主件+旁车一并清');
    assert.equal(store.listRecordings('u-me').length, 1, '删后只剩一段');

    // ⑤ recordingsDir 给出该用户录像的磁盘位置（在文件根内、以 <用户>/recordings 结尾）
    const folder = store.recordingsDir('u-me');
    assert.ok(folder.endsWith(path.join('u-me', 'recordings')), 'recordingsDir 应是 <用户>/recordings');
    assert.ok(folder.startsWith(store.directory), '录像目录必须在文件根内');

    // ⑥ 非白名单 category 必须被拒（防把字节写进不可对外托管/不可删的目录）
    await assert.rejects(
      store.saveStream('u-me', Readable.from(Buffer.from('x')), { category: 'secrets', mime: 'video/webm' }),
      /非法|类型/,
      'saveStream 非白名单 category 必须拒绝',
    );
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// 对话被删时只清「仅被删会话引用」的文件：被留存会话还在用的同一份产物绝不误删（防删 A 连累 B）。
test('ConversationStore.mediaUrlsToPurge：只回收仅被删会话引用的图/视频/文档 URL，被留存会话仍引用的绝不回收', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-purge-'));
  try {
    const store = new ConversationStore(appRoot);
    const ws = 'ws-1';
    // A 独有：图 imgA、视频 vidA、文档 docA；共享 shared 同时被 A 与 B 引用
    store.upsert(ws, {
      id: 'A', title: 'A', updatedAt: 2,
      messages: [
        { role: 'assistant', content: '给你图和视频', images: ['/api/media/u/images/imgA.png'], videos: ['/api/media/u/video/vidA.mp4'] },
        { role: 'assistant', content: '还有文档', docs: [{ url: '/api/media/u/files/docA.docx', name: 'A' }, { url: '/api/media/u/files/shared.pptx', name: '共享' }] },
      ],
    });
    // B 保留，引用 imgB 与 shared（shared 与 A 同一份）
    store.upsert(ws, {
      id: 'B', title: 'B', updatedAt: 1,
      messages: [
        { role: 'assistant', content: '我也用到共享那份', images: ['/api/media/u/images/imgB.png'], docs: [{ url: '/api/media/u/files/shared.pptx', name: '共享' }] },
      ],
    });

    const purge = store.mediaUrlsToPurge(ws, ['A']).sort();
    // A 独有的三份应回收；shared 因 B 仍在用 → 绝不回收；imgB 属于 B、根本不在被删集合
    assert.deepEqual(
      purge,
      ['/api/media/u/files/docA.docx', '/api/media/u/images/imgA.png', '/api/media/u/video/vidA.mp4'].sort(),
      '只回收 A 独有的图/视频/文档，shared 与 imgB 都不在内',
    );
    assert.ok(!purge.includes('/api/media/u/files/shared.pptx'), 'B 仍引用的共享文件绝不回收（防删 A 连累 B）');

    // 删不存在的会话 / 空 ids → 空回收集合（绝不误删）
    assert.deepEqual(store.mediaUrlsToPurge(ws, []), [], '空 ids 不回收任何文件');
    assert.deepEqual(store.mediaUrlsToPurge(ws, ['ghost']), [], '删幽灵会话不回收任何文件');

    // 同时删 A、B → 两条都没了，shared 无留存引用 → 这时才该被回收
    const purgeAll = store.mediaUrlsToPurge(ws, ['A', 'B']);
    assert.ok(purgeAll.includes('/api/media/u/files/shared.pptx'), '当 A、B 都删时，shared 无人再引用，应可回收');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 本地语音合成换 Kokoro 后的克隆诚实收口（用户 2026-07-21「MOSS-TTS-Nano 不好用，换 GitHub 上最好的开源免费 TTS」）——
//   新模型 Kokoro-82M（Apache 2.0·103 个中文音色·纯 CPU）**没有参考音频编码能力 → 做不了声音克隆**。
//   按「不能做的事直接别做（5g）」：前端本地档**不摆克隆按钮**（如实写明要走 MiniMax 云端档）；
//   本地 tts_server /clone 如实回 400 人话；旧 MOSS 克隆音色（custom_voices.json）随旧模型一并移除。
//   浏览器嗓音档**做不了**克隆（网页标准只能用系统装好的嗓音、没有注入自定义音色的入口）——如实不摆按钮。
test('本地语音合成 Kokoro 化：克隆诚实收口+音色分组下拉 整条链在位', () => {
  // ① 后端 local-multimodal.ts：ttsClone 仍在（透传本地服务 400 人话）+ voices 规范化 + voiceDetails 透传
  const localMM = fs.readFileSync(new URL('../src/media/local-multimodal.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(localMM.includes('export async function ttsClone'), 'local-multimodal 必须有 ttsClone（本地克隆代理·透传服务端人话）');
  assert.ok(localMM.includes('badInput'), '服务端 400 人话必须区分 badInput（上层回 400 原样展示，绝不笼统 502）');
  assert.ok(localMM.includes('voiceDetails'), '状态必须带 voiceDetails（前端下拉显示人话名并分组）');
  assert.ok(localMM.includes('Kokoro 不支持声音克隆'), '必须写明 Kokoro 不支持声音克隆（诚实收口，绝不假装能克隆）');
  assert.ok(localMM.includes('kokoro-v1.1-zh.onnx'), 'ttsStartable 必须改认 Kokoro 模型文件（旧 MOSS manifest 已删）');

  // ② 后端 routes.ts：/tts/clone 的 engine=local 分路仍在（透传本地服务 400 人话）——绝不要求配语音模型
  const routesSrc = readChatFamilySrc();
  assert.ok(/engine\s*\?\?\s*''\)\.trim\(\)\s*===\s*'local'/.test(routesSrc), '/tts/clone 必须有 engine=local 分路');
  assert.ok(routesSrc.includes('localTtsClone(buf)'), 'local 分路必须走 localTtsClone（全程本机，绝不上传任何平台）');
  const idxLocal = routesSrc.indexOf('localTtsClone(buf)');
  const idxSpeechGen = routesSrc.indexOf('resolveSpeechGen(store, a.workspaceKey)', routesSrc.indexOf("r.post('/tts/clone'"));
  assert.ok(idxLocal > 0 && idxSpeechGen > 0 && idxLocal < idxSpeechGen, 'local 分路必须在「要求配语音模型」之前 return');

  // ③ 前端 VoicePanel：本地档**不摆克隆按钮**（5g：不能做的事直接别做）+ 音色按组下拉 + 诚实指路 MiniMax
  const vp = fs.readFileSync(new URL('../../frontend/src/components/VoicePanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!vp.includes('LOCAL_CLONE_MIN_S'), '本地克隆下限必须移除（Kokoro 做不了克隆，不留死代码）');
  assert.ok(!vp.includes('localCloneVoices'), '本地「我的克隆音色」分组必须移除（旧 MOSS 克隆音色已随旧模型移除）');
  assert.ok(vp.includes('localVoiceGroups'), '本地音色下拉必须按组显示（中文女声/中文男声/英文·103 个音色）');
  assert.ok(vp.includes('不支持克隆'), '本地档必须如实写明 Kokoro 不支持克隆并指路 MiniMax（别让用户找不到克隆入口瞎猜）');
  assert.ok(vp.includes('v !== cloneEngine'), '录音期间切档必须丢弃录音（绝不留一个隐形麦克风开着）');
  assert.ok(vp.includes('没有注入自定义音色的入口'), '浏览器嗓音做不了克隆必须如实写明（不摆做不到的按钮）');

  // ④ 本地 tts_server.py（gitignored·随多 GB 本地多模态包走——没装包的机器跳过，装了的机器钉死端点不回潮）
  const ttsServerPath = new URL('../../../本地多模态/engines/tts_server.py', import.meta.url);
  if (fs.existsSync(ttsServerPath)) {
    const sv = fs.readFileSync(ttsServerPath, 'utf8').replace(/\r\n/g, '\n');
    assert.ok(sv.includes('def clone('), 'tts_server 必须保留 /clone 端点（如实回 400 人话，不是删掉变 404）');
    assert.ok(sv.includes('不支持声音克隆'), 'tts_server /clone 必须如实告知 Kokoro 不支持声音克隆并指路');
    assert.ok(sv.includes('Kokoro'), 'tts_server 必须是 Kokoro 版（旧 MOSS 版已整体移除）');
    assert.ok(sv.includes('voice_details'), '/status 必须带 voice_details（显示名+分组）');
    assert.ok(!sv.includes('ort_cpu_runtime'), 'tts_server 绝不再依赖 MOSS 内核 ort_cpu_runtime（已删本体）');
  }

  // ⑤ e2e：engine=local 的 HTTP 契约状态已进 e2e-tts（必拒端口下确定性 503·任何机器都能跑）
  const e2e2 = fs.readFileSync(new URL('./e2e-tts.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(e2e2.includes("engine: 'local'"), 'e2e-tts 必须覆盖本地克隆分路的契约状态');
});

test('接口文件交付·产出事件抽取 producedFilesFromEvent（#437 收尾）：文档/图片/视频事件被抽出（此前接口只认 delta/error、其余直接丢弃→外部调用只收到「已生成…」却拿不到文件），正文/报错等非文件事件抽空（→纯文字问答零回归）', () => {
  // 零回归底线：正文/报错/记忆/收尾等**非文件事件一律抽空**——接口纯文字问答不含文件事件，故文件交付逻辑对它零触碰。
  assert.deepEqual(producedFilesFromEvent({ type: 'delta', text: '你好' }), [], 'delta(正文)不是文件事件');
  assert.deepEqual(producedFilesFromEvent({ type: 'error', error: 'x' }), [], 'error 不是文件事件');
  assert.deepEqual(producedFilesFromEvent({ type: 'memory', text: 'x' }), [], 'memory 不是文件事件');
  assert.deepEqual(producedFilesFromEvent({ type: 'done' }), [], 'done 不是文件事件');
  assert.deepEqual(producedFilesFromEvent('不是对象'), [], '非对象输入不炸、抽空');
  assert.deepEqual(producedFilesFromEvent(null), [], 'null 不炸、抽空');
  // 文档（make_document / 音频等走 file 事件）：抽出 kind=file，带原名/扩展名/mime/b64。
  const fileEv = producedFilesFromEvent({ type: 'file', name: '方案.docx', ext: 'docx', mime: 'application/msword', b64: 'QQ==' });
  assert.equal(fileEv.length, 1, 'file 事件抽出一份');
  assert.equal(fileEv[0].kind, 'file');
  assert.equal(fileEv[0].name, '方案.docx');
  assert.equal(fileEv[0].b64, 'QQ==');
  assert.deepEqual(producedFilesFromEvent({ type: 'file', name: 'x' }), [], 'file 事件缺 b64（只是提示行）→ 不抽（绝不落空文件）');
  // 图片（make_image）：images 数组里带 b64 的待落盘、只带 url 的（提供商已托管）直接引用、空项/无效项跳过。
  const imgEv = producedFilesFromEvent({ type: 'image', images: [{ b64: 'AAAA', mime: 'image/png' }, { url: 'https://cdn/x.png' }, {}, null] });
  assert.equal(imgEv.length, 2, 'b64 项 + url 项各抽一个，空项/无效项跳过');
  assert.equal(imgEv[0].kind, 'image');
  assert.equal(imgEv[0].b64, 'AAAA');
  assert.equal(imgEv[1].kind, 'image');
  assert.equal(imgEv[1].url, 'https://cdn/x.png');
  // 视频（make_video）：抽出 kind=video，带 b64/mime。
  const vidEv = producedFilesFromEvent({ type: 'video', video: { b64: 'BBBB', mime: 'video/mp4' } });
  assert.equal(vidEv.length, 1);
  assert.equal(vidEv[0].kind, 'video');
  assert.equal(vidEv[0].b64, 'BBBB');
  assert.deepEqual(producedFilesFromEvent({ type: 'video', video: {} }), [], 'video 缺 b64 → 不抽');
});

// —— PPT 在线编辑「正在处理」提示的决策纯函数 pptWaitKind（#588·用户 2026-07-10：换版式 / 另存为要等几秒，中间没反应，用户会以为卡死，要一眼看到在忙）——
//   前端 utils/pptWaitKind.ts·纯函数零 DOM·tsx 直接真跑。钉死这条 crux：**连续打字改文字绝不弹大遮罩**——
//   只有换版式 / 加·删·移·复制页这类「离散点按」才弹；否则每敲一字预览就被大遮罩盖住、「已等待 N 秒」越数越吓人
//   （这正是我做时自己揪出、险些做反的那处：光凭 previewPending 就弹，会把打字也当成卡死）。绿≠真能用，故把决策真跑一遍钉死。
test('PPT 在线编辑等待提示 pptWaitKind：另存为压一切·离散动作才弹大遮罩·打字绝不弹（#588）', async () => {
  const { pptWaitKind } = await import('../../frontend/src/utils/pptWaitKind.js');
  const S = (o: Partial<{ busy: boolean; bigWait: boolean; previewPending: boolean; previewing: boolean }>) => ({
    busy: false,
    bigWait: false,
    previewPending: false,
    previewing: false,
    ...o,
  });

  // ① 另存为(busy)最优先：不管其它标志如何一律 'save'（另存为期间整个面板都在等这件事，压过一切）
  assert.equal(pptWaitKind(S({ busy: true })), 'save', '另存为进行中→save');
  assert.equal(
    pptWaitKind(S({ busy: true, bigWait: true, previewPending: true, previewing: true })),
    'save',
    '另存为压过换版式等一切→仍 save',
  );

  // ② 离散点按(bigWait)＋确有一次重渲在跑或在 600ms 防抖里排队 → 'preview'（换版式/加删移复制页最像卡死，要弹正中大遮罩）
  assert.equal(pptWaitKind(S({ bigWait: true, previewing: true })), 'preview', '换版式重渲飞行中→preview');
  assert.equal(
    pptWaitKind(S({ bigWait: true, previewPending: true })),
    'preview',
    '换版式刚点下、还在防抖空窗→preview（点下那刻就有提示，把最像卡死的空窗盖住）',
  );

  // ③ 【crux】光打字：previewPending 为真但没 bigWait → ''（打字即改即见、只顶部小圆点轻提示，绝不弹大遮罩盖住预览）
  assert.equal(pptWaitKind(S({ previewPending: true })), '', '打字触发的重渲绝不弹大遮罩');
  assert.equal(
    pptWaitKind(S({ previewPending: true, previewing: true })),
    '',
    '打字重渲已在飞行中也绝不弹大遮罩（这条做反了就是每敲一字盖住预览）',
  );

  // ④ bigWait 悬空但这一轮重渲已结束（previewPending/previewing 都归假）→ ''（大遮罩到此收掉、绝不空挂）
  assert.equal(pptWaitKind(S({ bigWait: true })), '', 'bigWait 悬空但没有在跑的重渲→不弹（自愈：doRender finally 会清 bigWait）');
  // ⑤ 静止：全假 → ''
  assert.equal(pptWaitKind(S({})), '', '什么都没发生→不弹');

  // —— 源码门禁：PptEditPanel.vue 走 import 用 pptWaitKind、computed 不再本地内联三元（同一逻辑只留一处·避免两处漂移）——
  const pe = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(
    /import \{[^}]*\bpptWaitKind\b[^}]*\} from '\.\.\/utils\/pptWaitKind'/.test(pe),
    '等待提示决策必须 import 自 utils/pptWaitKind（同一逻辑只留一处·门禁真跑的就是它）',
  );
  assert.ok(pe.includes('pptWaitKind({'), 'computed 要调用 pptWaitKind（把四个响应式标志喂进去）');
  // 不得再把那条三元判断内联回 .vue（防两处漂移：一处改了另一处忘改）
  assert.ok(!/busy\.value \? 'save'/.test(pe), 'PptEditPanel.vue 不得再本地内联 waitKind 三元（已搬进 pptWaitKind）');
});

// —— 换版式后必须回到「刚改的那一页」，绝不跳到邻页（#589·用户 2026-07-10 亲遇：改完「企业为什么需要 AI 品牌管理系统」
//   这页的版式、一渲完却跳到隔壁「品牌工作的真正矛盾」那页，得再点一次缩略图才回得来）。
//   病根＝pickLayout（换版式）只置了 bigWait 弹遮罩、却漏了记下「整份重排后要回选哪一源页」的 pendingSelectPageIdx，
//   于是重渲结束时 doRender 落进 else 分支、保留了会漂移的**视觉幻灯片序号**——换版式常改变拆页/页数，同一视觉序号
//   渲完就指向了另一源页，看起来就是「跳到邻页」。修法＝pickLayout 先把当前源页记进 pendingSelectPageIdx，重渲落地时
//   doRender 再按 pageIdxOfSlide 找回映射到那一源页的首张幻灯片、精确回选（记→消费→落地一条链，缺一环都会跳邻页）。
//   这张门禁离线读 PptEditPanel.vue 源码：按大括号配平抠出 pickLayout 函数体，钉死它把 pendingSelectPageIdx 记成
//   selPageIdx.value（正被换版式那一页）；再钉住落地处确实取出 want、清空、按 pageIdxOfSlide(...)===want 找回那一源页
//   （整条链都在）。加/删/移/大改页现已统一改由「直接改大纲」完成、不再是离散按钮，故此处只钉换版式这一条重排链。红先行→修完转绿。
test('PPT 在线编辑换版式后回到原页：pickLayout 必须记下 pendingSelectPageIdx 绝不跳邻页（#589）', () => {
  const pe = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // 按大括号配平抠出某个顶层 function 的函数体（比正则更稳；这几个函数体里的对象字面量 { } 都是配平的）。
  const fnBody = (name: string): string => {
    const at = pe.indexOf('function ' + name + '(');
    if (at < 0) return '';
    const open = pe.indexOf('{', at);
    if (open < 0) return '';
    let depth = 0;
    for (let i = open; i < pe.length; i++) {
      if (pe[i] === '{') depth++;
      else if (pe[i] === '}' && --depth === 0) return pe.slice(open + 1, i);
    }
    return '';
  };

  const pick = fnBody('pickLayout');
  assert.ok(pick, '应能在 PptEditPanel.vue 里找到 pickLayout 函数');
  // 【核心·红先行】换版式必须记下「重排后回选哪一源页」——否则渲完会跳邻页（本次 bug 的根因）
  assert.ok(
    /pendingSelectPageIdx\s*=/.test(pick),
    'pickLayout（换版式）必须记下 pendingSelectPageIdx：整份重排后要回到刚改的那一页，绝不跳邻页',
  );
  // 回选的正是「当前选中的源页」＝换版式改的那一页
  assert.ok(
    /pendingSelectPageIdx\s*=\s*selPageIdx\.value/.test(pick),
    'pickLayout 记下的应是 selPageIdx.value（正被换版式那一页），重排后精确回到它',
  );
  // 【消费·落地】只记不消费＝白记：重渲结束时必须真取出 want、清空，再按 pageIdxOfSlide 找回映射到那一源页的首张幻灯片回选。
  //   （少了「按 pageIdxOfSlide 找源页」这一环，回选拿的还是会漂移的视觉序号，换版式改了拆页/页数后照样跳邻页——整条链都得在。）
  assert.ok(
    /const\s+want\s*=\s*pendingSelectPageIdx\s*;/.test(pe),
    '重渲落地处必须取出 pendingSelectPageIdx（记下的那一源页）来消费',
  );
  assert.ok(
    /pendingSelectPageIdx\s*=\s*null\s*;/.test(pe),
    '消费后必须把 pendingSelectPageIdx 清空（这一轮只回选一次，别粘住影响下一轮打字重渲）',
  );
  assert.ok(
    /pageIdxOfSlide\([^)]*\)\s*===\s*want/.test(pe),
    '落地时必须按 pageIdxOfSlide(...)===want 找回映射到那一源页的首张幻灯片（拿源页序号而非会漂移的视觉序号），才不跳邻页',
  );
});

// —— PPT 在线编辑「中间大预览」该渲多宽 clampStageWidth（#590·用户 2026-07-10：右侧当页 PPT 的显示区域要放大些看得更清楚）——
//   前端 utils/clampStageWidth.ts·纯函数零 DOM·tsx 直接真跑。病根＝预览宽度原被死钉在 720px，而中列足有 ~960px 宽、
//   白瞎了大半；把上限放宽到 1024，预览随中列可用宽度长满、更大更清楚。这张门禁钉死：宽容器里不再被 720 卡住、
//   下限/减 2px 两条护栏仍在，且 .vue 走 import 用它（同一逻辑只留一处·不再本地内联那个 720 上限）。
test('PPT 在线编辑大预览宽度 clampStageWidth：放宽到 1024 不再被 720 卡小·护栏仍在（#590）', async () => {
  const { clampStageWidth } = await import('../../frontend/src/utils/clampStageWidth.js');

  // 【核心】宽容器（中列 ~960px）里预览要长满、绝不再被 720 卡住（这正是本次「显小」的根因）
  assert.equal(clampStageWidth(986), 984, '宽容器里预览＝容器宽减 2px（长满中列），不再被 720 上限卡小');
  assert.ok(clampStageWidth(986) > 720, '放宽后必须明显大于旧的 720（否则等于没改）');
  // 上限护栏：极宽时封顶 1024（别在超宽屏上无限撑大、把下方编辑区挤没）
  assert.equal(clampStageWidth(4000), 1024, '超宽容器封顶 1024');
  // 下限护栏：再窄也保底 240（别缩成邮票看不清）
  assert.equal(clampStageWidth(100), 240, '极窄容器保底 240');
  assert.equal(clampStageWidth(0), 240, '容器测得 0 也保底 240（不返回负数/0）');
  // 中段：正常按「容器宽减 2px」走
  assert.equal(clampStageWidth(600), 598, '中段＝容器宽减 2px');

  // —— 源码门禁：PptEditPanel.vue 走 import 用 clampStageWidth、measure 不再本地内联那个 720 上限（同一逻辑只留一处）——
  const pe = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(
    /import \{[^}]*\bclampStageWidth\b[^}]*\} from '\.\.\/utils\/clampStageWidth'/.test(pe),
    '大预览宽度必须 import 自 utils/clampStageWidth（同一逻辑只留一处·门禁真跑的就是它）',
  );
  assert.ok(pe.includes('clampStageWidth(w)'), 'measure 要调用 clampStageWidth(w) 算预览宽度');
  // 不得再把那个 720 上限内联回 .vue（防两处漂移：一处改了另一处忘改；也防有人手滑把预览又钉回 720）
  assert.ok(!/Math\.floor\(w\) - 2\), 720\)/.test(pe), 'PptEditPanel.vue 不得再本地内联 720 上限（已搬进 clampStageWidth）');
});

// —— PPT 在线编辑「页内直接编辑」写回纯逻辑 pptOnSlideEdit（#591·用户 2026-07-10：不要把编辑和显示分开，
//   像 PowerPoint 那样点哪改哪）——引擎渲染时给页标题 / 底部小结的文字框盖了出身记号（src=title/takeaway），
//   预览把带记号的框做成可点进去直接改；改完（失焦/回车）→ 这两个纯函数：①把记号映射成页对象字段、②把 contenteditable
//   里读到的原始文本规整成单行，从而与右侧表单编辑写进**同一个字段**（同一逻辑只留一处·绝不误改别的框）。
//   前端 utils/pptOnSlideEdit.ts·纯函数零 DOM·tsx 直接真跑；再离线读两个 .vue 源码钉死「引擎盖章→预览做成可编辑→
//   写回走这两个纯函数→与表单同字段」这条链一环不缺、且「页内正在编辑时先按住重渲」的护栏在（否则预览一重排冲掉编辑框）。
test('PPT 在线编辑页内直接编辑 pptOnSlideEdit：记号映射对·文本规整成单行·写回与表单同字段·编辑期按住重渲（#591）', async () => {
  const { pptEditFieldOfSrc, pptEditTargetOfSrc, normalizePptEditText } = await import('../../frontend/src/utils/pptOnSlideEdit.js');

  // ① 出身记号 → 页对象字段：只认 title / takeaway，其余（含 undefined/null/陌生值/空串）一律 null（绝不误改别的框）
  assert.equal(pptEditFieldOfSrc('title'), 'title', "src='title' → 写页标题字段");
  assert.equal(pptEditFieldOfSrc('takeaway'), 'takeaway', "src='takeaway' → 写小结字段");
  assert.equal(pptEditFieldOfSrc(undefined), null, '无记号（普通文字框）→ 不认、不写');
  assert.equal(pptEditFieldOfSrc(null), null, 'null → 不认、不写');
  assert.equal(pptEditFieldOfSrc('bullets'), null, "'bullets'（复数·非 bullet:{数字}）→ 不是单值字段（要点走 pptEditTargetOfSrc 单独解析，见 #592）");
  assert.equal(pptEditFieldOfSrc('owl:title'), null, '带前缀的原始名 → 不认（映射只吃已还原的 token，绝不误判）');
  assert.equal(pptEditFieldOfSrc(''), null, '空串 → 不认、不写');
  // 封面大标题 / 副标题：写的是**整份 PPT** 的 title/subtitle（deck），不是某内容页的字段——故 pptEditFieldOfSrc（只吐页字段）返回 null，
  // 走 pptEditTargetOfSrc 才拿到 { kind:'deck', field } 落点（用户 2026-07-10：在线编辑默认落在封面，此前封面无可编辑框「点了没反应」）。
  assert.equal(pptEditFieldOfSrc('cover_title'), null, "封面大标题写整份 PPT 的 title（deck）·非内容页字段 → pptEditFieldOfSrc 返回 null");
  assert.equal(pptEditFieldOfSrc('cover_subtitle'), null, '封面副标题同理（deck）→ pptEditFieldOfSrc 返回 null');
  assert.deepEqual(pptEditTargetOfSrc('cover_title'), { kind: 'deck', field: 'title' }, "src='cover_title' → 写整份 PPT 的 title（封面大标题·deck）");
  assert.deepEqual(pptEditTargetOfSrc('cover_subtitle'), { kind: 'deck', field: 'subtitle' }, "src='cover_subtitle' → 写整份 PPT 的 subtitle（封面副标题·deck）");

  // ② contenteditable 读到的原始文本 → 规整成单行（与表单单行 input 同口径）：换行/不换行空格折成空格、连续空白折一个、去首尾
  assert.equal(normalizePptEditText('核心能力'), '核心能力', '干净单行原样返回');
  assert.equal(normalizePptEditText('  前后留白  '), '前后留白', '去掉首尾空白（与表单一致）');
  assert.equal(normalizePptEditText('第一行\n第二行'), '第一行 第二行', '回车换行折成空格（标题/小结是单行、不容多行）');
  assert.equal(normalizePptEditText('第一行\r\n第二行'), '第一行 第二行', 'CRLF 也折成一个空格');
  assert.equal(normalizePptEditText('多  个   空格'), '多 个 空格', '连续空白折成一个');
  assert.equal(normalizePptEditText('不 换 行'), '不 换 行', '不换行空格(U+00A0，粘贴常带)→普通空格');
  assert.equal(normalizePptEditText(''), '', '空 → 空串');
  assert.equal(normalizePptEditText(null), '', 'null → 空串（绝不抛错、绝不写 "null" 进去）');
  assert.equal(normalizePptEditText(undefined), '', 'undefined → 空串');

  // —— 源码门禁一·PptSlideView.vue：带记号的文字框在 editable 时做成可编辑，失焦提交、聚焦上报（页内直接编辑的「显示即编辑」端）——
  const sv = fs
    .readFileSync(new URL('../../frontend/src/components/PptSlideView.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(/defineProps<\{[\s\S]*?\beditable\?: boolean[\s\S]*?\}>/.test(sv), 'PptSlideView 要有 editable 开关（只有大预览当前页才传 true，缩略图一律不可编辑）');
  assert.ok(/defineEmits<\{[\s\S]*?\bedit:\s*\[src:[\s\S]*?\bediting:\s*\[active:[\s\S]*?\}>/.test(sv), 'PptSlideView 要抛 edit（提交 src+文本）与 editing（焦点态）两个事件');
  assert.ok(/function isEditableText\(/.test(sv), '要有 isEditableText：判「可编辑 且 这框带认得的出身记号（标题/小结/第 k 条要点）」');
  assert.ok(/import \{[^}]*\bpptEditTargetOfSrc\b[^}]*\} from '\.\.\/utils\/pptOnSlideEdit'/.test(sv), 'PptSlideView 判可编辑也走同一解析源 pptEditTargetOfSrc（绝不各写各的·同一逻辑只留一处）');
  assert.ok(/const src = it\.src/.test(sv) && /pptEditTargetOfSrc\(src\) !== null/.test(sv), '带认得记号（title/takeaway/bullet:{k}）的框才可编辑，普通文字框绝不可编辑（editableSrcOf 取 it.src、老口径走同一解析源 pptEditTargetOfSrc·要点走 #592）');
  assert.ok(/:contenteditable="isEditableText\(/.test(sv), '带记号的文字框在 editable 时才 contenteditable（点进去直接改）');
  assert.ok(sv.includes('onSlideEditBlur'), '失焦要提交（onSlideEditBlur 读 innerText 抛给外层）');
  assert.ok(/ev\.key === 'Enter' && !isImeEvent\(ev\)/.test(sv), '回车＝提交但要避开输入法拼字（拼字时回车是确认候选词、不当提交）');

  // —— 源码门禁二·PptEditPanel.vue：写回走两个纯函数、与表单同字段；大预览接上 editable/edit/editing；编辑期先按住重渲——
  const pe = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(
    /import \{[^}]*\bpptEditTargetOfSrc\b[^}]*\bnthNonEmptyBulletIndex\b[^}]*\bnormalizePptEditText\b[^}]*\} from '\.\.\/utils\/pptOnSlideEdit'/.test(pe),
    '写回解析/换算下标/规整必须 import 自 utils/pptOnSlideEdit（同一逻辑只留一处·门禁真跑的就是它）',
  );
  // onSlideEdit：解析记号→目标（字段 or 第 k 条要点）、规整文本，写回 selPage（与右侧表单同一字段/同一条，绝不各写各的）
  assert.ok(/function onSlideEdit\(/.test(pe), '要有 onSlideEdit：页内提交的落点');
  assert.ok(pe.includes('pptEditTargetOfSrc(src)'), 'onSlideEdit 要用 pptEditTargetOfSrc 把记号解析成写回目标（字段 or 第 k 条要点，要点分支门禁见 #592）');
  assert.ok(pe.includes('normalizePptEditText(text)'), 'onSlideEdit 要用 normalizePptEditText 规整文本');
  assert.ok(/p\[field\]\s*=\s*val/.test(pe), '写回 selPage 的对应字段（title/takeaway）——触发 watch(pages,deep) 与表单编辑同一条重渲路');
  // 封面大标题/副标题＝写整份 PPT 的 title/subtitle（deck 分支），且必须**赶在 selPage 判空之前**处理（封面无源页对象·否则被挡掉「点了没反应」）
  assert.ok(/target\.kind === 'deck'/.test(pe), 'onSlideEdit 要按 target.kind==="deck" 单开一支写回封面大标题/副标题（写整份 PPT 的 title/subtitle）');
  assert.ok(/title\.value = val/.test(pe) && /subtitle\.value = val/.test(pe), 'deck 分支写回 title.value/subtitle.value（与右侧表单顶部同名 input 同一字段·同一逻辑只留一处）');
  // 只在 onSlideEdit 函数体内看顺序（selPage.value 在别的函数里也取，不能用全局 indexOf 找第一处·会误判）
  const oseBody = pe.slice(pe.indexOf('function onSlideEdit('), pe.indexOf('function onSlideEditing('));
  assert.ok(
    oseBody.includes("target.kind === 'deck'") &&
      oseBody.includes('const p = selPage.value') &&
      oseBody.indexOf("target.kind === 'deck'") < oseBody.indexOf('const p = selPage.value'),
    'deck 分支必须排在 `const p = selPage.value; if (!p) return` 之前——封面无源页对象，否则永远被判空挡掉（用户 2026-07-10「点封面没反应」根因）',
  );
  // 大预览接线：把 editable/edit/editing 三样都接上（缺一个页内编辑就不通）
  assert.ok(/:editable="centerEditable"/.test(pe) && /:direct-edit="previewIsPristine"/.test(pe), '大预览可编辑由 centerEditable 总闸决定，并把 direct-edit 模式（直读成品态·所有 PPT 按 shape 句柄逐框直接改）透传给 PptSlideView');
  assert.ok(/const centerEditable = computed<boolean>\(\(\) => \(previewIsPristine\.value \? true : selCanInlineEdit\.value\)\)/.test(pe), 'centerEditable＝直读成品态恒可编（所有 PPT 每个带 oid 的框都能点改·不看 mode/锁），否则（进了大纲重渲态）沿用老口径 selCanInlineEdit（自研 PPT 大纲编辑·零回归）');
  assert.ok(/const selCanInlineEdit = computed<boolean>\(\(\) =>[\s\S]*?mode\.value === 'visual'[\s\S]*?!\(selPage\.value && selPage\.value\.locked\)/.test(pe), 'selCanInlineEdit＝视觉模式 且 非「锁住的内容页」：封面/目录/结尾无源页(selPage 为 null·非锁)一律放行，故封面大标题/副标题可点改');
  assert.ok(/@edit="onSlideEdit"/.test(pe), '大预览的 edit 事件接到 onSlideEdit');
  assert.ok(/@editing="onSlideEditing"/.test(pe), '大预览的 editing 事件接到 onSlideEditing');
  // 【关键护栏】页内正在编辑时 scheduleRender 先按住不渲（否则预览一重排就把正在编辑的框连光标冲掉）
  const sr = pe.slice(pe.indexOf('function scheduleRender('), pe.indexOf('function renderNow('));
  assert.ok(/if \(slideEditing\.value\)/.test(sr), 'scheduleRender 必须在页内编辑时先按住重渲（护栏，别冲掉编辑框）');
  assert.ok(/renderDeferredWhileEditing = true/.test(sr), '编辑期间欠下的重渲要记着（renderDeferredWhileEditing），编辑一结束补上');
  assert.ok(/renderDeferredWhileEditing = false;\s*\n\s*scheduleRender\(\)/.test(pe), '编辑彻底结束（失焦一拍后）要把欠的那次重渲补上');
});

// —— PPT 在线编辑·「重绘背景·就地换」端到端接线（用户 2026-07-11「重绘背景也改成直接在成品上换」）——
//   链＝点重绘 → 保真态(previewIsPristine)直接在**当前成品**上就地只换被点页的满幅背景图（换图不换框·其余每个文字框/
//   图表逐字节不动·shape_id 全保留·顺带把没落盘的页内直接编辑一并烤进去）→ redrawPptBgInplace → 后端
//   /ppt/redraw-bg-inplace（鉴权+chat 权限墙）→ 真 spawn 引擎 ppt-redraw-bg 子命令。引擎换背景 + 子进程真跑已由
//   engine/tests/test_pptbg（TestSwapBackgroundsInplace + TestCmdPptRedrawInplace）与 dist 隔离真打验过；这里离线把
//   **前端→api→后端→引擎子命令**这条接线一环环钉死，免得像 #591（loop 把 isDirectEdit 改名却漏改门禁）那样源码改了、
//   门禁没跟上、功能悄悄烂掉还显示「全绿」。
test('PPT 在线编辑·重绘背景就地换：保真态直接在成品上换背景→后端路由→真 spawn 引擎 ppt-redraw-bg（接线一环不缺）', () => {
  const pe = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // ① 面板真导入 redrawPptBgInplace（就地换背景那口·同一逻辑只留一处）
  assert.ok(
    /import \{[^}]*\bredrawPptBgInplace\b[^}]*\} from '\.\.\/api\/chat'/.test(pe),
    '面板必须从 api/chat 导入 redrawPptBgInplace（就地换背景的调用入口）',
  );
  // ② 保真态另存＝按框逐字节写回（isByteFaithfulSave 恒等于 previewIsPristine）——重绘后底稿仍是保真态，故照样直接写回原 pptx
  assert.ok(
    /const isByteFaithfulSave = computed<boolean>\(\(\) => previewIsPristine\.value\)/.test(pe),
    'isByteFaithfulSave＝previewIsPristine：重绘后的新底稿仍是「直读成品」保真态，另存走按框写回真 pptx（分毫不差）',
  );
  // ③ redrawBg 里：保真态(previewIsPristine)这一支必须走 redrawPptBgInplace（就地换）；重排态才退回按大纲重渲 redrawPptBg
  const rbStart = pe.indexOf('async function redrawBg(');
  assert.ok(rbStart >= 0, '要找得到 redrawBg 函数');
  const rb = pe.slice(rbStart, rbStart + 4000);
  assert.ok(
    rb.includes('if (previewIsPristine.value) {') &&
      rb.includes('redrawPptBgInplace({') &&
      rb.indexOf('if (previewIsPristine.value) {') < rb.indexOf('redrawPptBgInplace({'),
    'redrawBg 的保真态分支（previewIsPristine）必须调 redrawPptBgInplace 就地换背景（否则又退化成整份按大纲重渲、丢掉逐字节保真）',
  );
  assert.ok(
    rb.includes('redrawPptBg({') && rb.indexOf('redrawPptBgInplace({') < rb.indexOf('redrawPptBg({'),
    'redrawBg 的非保真态（重排态）分支才退回 redrawPptBg 按大纲重渲——两支各管各，绝不混',
  );
  // ④ 重绘按钮：任意「直读成品」的 PPT（含外部/老 PPT·derived=true）都能就地重绘背景，故显示闸＝previewIsPristine || canRedesign
  assert.ok(
    /v-if="selSlide && \(previewIsPristine \|\| canRedesign\)" class="pe-redraw"/.test(pe),
    '重绘背景控件显示闸＝selSlide && (previewIsPristine || canRedesign)：任意直读成品态都能就地重绘（不再只限自研重排态）',
  );

  // ⑤ 前端 api/chat：redrawPptBgInplace → POST /api/chat/ppt/redraw-bg-inplace
  const chat = fs
    .readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(/export async function redrawPptBgInplace\(/.test(chat), 'api/chat 要导出 redrawPptBgInplace');
  assert.ok(chat.includes("'/api/chat/ppt/redraw-bg-inplace'"), 'redrawPptBgInplace 打 POST /api/chat/ppt/redraw-bg-inplace');

  // ⑥ 后端权限、页面选择和实际子命令由 unit/creative-http.test.ts 从 HTTP 请求到引擎参数逐项验证。
});

// —— PPT 页内直接编辑「正文要点」写回纯逻辑 pptEditTargetOfSrc + nthNonEmptyBulletIndex（#592·用户 2026-07-10 第二步：
//   把「正文各条要点」也做成页内点哪改哪·像 PowerPoint）——引擎渲染时给每条正文要点框盖了出身记号 src=bullet:{k}
//   （k＝该页**非空**要点里的第 k 条·0基·跳过用户刚加还没填字的空条），预览把带记号的要点框做成可编辑；改完（失焦/回车）→
//   ① pptEditTargetOfSrc 解析记号→写回目标（title/takeaway 单值字段 or 第 k 条要点）、
//   ② nthNonEmptyBulletIndex 把「第 k 条非空要点」换成 bullets 数组真实下标，从而与右侧表单第 idx 条 <input> 写**同一条**；
//   对不上（拆页错位 / 空条漂移 / 越界）宁可不写，绝不误落到别条（§最危险的静默改错）。纯函数 tsx 直接真跑；
//   再离线读两个 .vue 源码钉死「要点框可编辑→写回换算真实下标→越界不写」这条链一环不缺（与 #591 标题/小结共用同一解析源）。
test('PPT 页内直接编辑正文要点 pptEditTargetOfSrc/nthNonEmptyBulletIndex：记号解析对·非空第 k 条换算真实下标·认不得不动·越界不写（#592）', async () => {
  const { pptEditTargetOfSrc, pptEditFieldOfSrc, nthNonEmptyBulletIndex } = await import(
    '../../frontend/src/utils/pptOnSlideEdit.js'
  );

  // ① 出身记号 → 写回目标：title/takeaway 是单值字段；bullet:{k} 是第 k 条非空要点（0基）
  assert.deepEqual(pptEditTargetOfSrc('title'), { kind: 'field', field: 'title' }, "src='title' → 单值字段 title");
  assert.deepEqual(pptEditTargetOfSrc('takeaway'), { kind: 'field', field: 'takeaway' }, "src='takeaway' → 单值字段 takeaway");
  assert.deepEqual(pptEditTargetOfSrc('bullet:0'), { kind: 'bullet', seq: 0 }, 'bullet:0 → 第 0 条非空要点');
  assert.deepEqual(pptEditTargetOfSrc('bullet:7'), { kind: 'bullet', seq: 7 }, 'bullet:7 → 第 7 条（拆页后绝对序号也落对）');
  assert.deepEqual(pptEditTargetOfSrc('bullet:12'), { kind: 'bullet', seq: 12 }, 'bullet:12 → 多位数序号也认');

  // 单值字段的老助手 pptEditFieldOfSrc 与 target 口径一致（title/takeaway 才是字段，要点类返回 null·沿用旧调用方口径）
  assert.equal(pptEditFieldOfSrc('title'), 'title', 'pptEditFieldOfSrc 与 target 一致：title');
  assert.equal(pptEditFieldOfSrc('takeaway'), 'takeaway', 'pptEditFieldOfSrc 与 target 一致：takeaway');
  assert.equal(pptEditFieldOfSrc('bullet:0'), null, '要点类不是单值字段（pptEditFieldOfSrc 只吐 title/takeaway）');

  // ② 认不得的记号一律 null（绝不误改·§认不得就不动）——镜像引擎 src[7:].isdigit()：只认 bullet:{纯数字}
  assert.equal(pptEditTargetOfSrc(undefined), null, '无记号（普通文字框）→ 不认');
  assert.equal(pptEditTargetOfSrc(null), null, 'null → 不认');
  assert.equal(pptEditTargetOfSrc(''), null, '空串 → 不认');
  assert.equal(pptEditTargetOfSrc('bullet:'), null, 'bullet: 后没数字 → 不认（绝不当第 NaN 条）');
  assert.equal(pptEditTargetOfSrc('bullet:-1'), null, 'bullet:-1（负号）→ 不认');
  assert.equal(pptEditTargetOfSrc('bullet:x'), null, 'bullet:x（非数字）→ 不认');
  assert.equal(pptEditTargetOfSrc('bullet:1.5'), null, 'bullet:1.5（小数点）→ 不认（只认纯数字）');
  assert.equal(pptEditTargetOfSrc('bullet: 1'), null, "'bullet: 1'（带空格）→ 不认");
  assert.equal(pptEditTargetOfSrc('owl:bullet:0'), null, 'owl:bullet:0（带前缀原始名）→ 不认（映射只吃已还原 token）');

  // ③ 「第 seq 条非空要点」→ bullets 数组真实下标：跳过用户刚加还没填字的空条（与右侧表单同一套跳空口径）
  const full = [{ text: 'A' }, { text: 'B' }, { text: 'C' }];
  assert.equal(nthNonEmptyBulletIndex(full, 0), 0, '全非空：第 0 条 → 下标 0');
  assert.equal(nthNonEmptyBulletIndex(full, 2), 2, '全非空：第 2 条 → 下标 2');
  const holes = [{ text: '' }, { text: 'A' }, { text: '   ' }, { text: 'B' }, { text: 'C' }];
  assert.equal(nthNonEmptyBulletIndex(holes, 0), 1, '夹空条：第 0 条非空 → 跳过 [0] 空条落下标 1');
  assert.equal(nthNonEmptyBulletIndex(holes, 1), 3, '夹空条：第 1 条非空 → 跳过 [2] 纯空白落下标 3');
  assert.equal(nthNonEmptyBulletIndex(holes, 2), 4, '夹空条：第 2 条非空 → 下标 4');

  // 越界 / 非法一律 -1（调用方据此「宁可不写、绝不误落别条」）
  assert.equal(nthNonEmptyBulletIndex(full, 3), -1, '第 3 条不存在（只有 3 条非空）→ -1');
  assert.equal(nthNonEmptyBulletIndex(holes, 3), -1, '夹空条：第 3 条非空不存在 → -1');
  assert.equal(nthNonEmptyBulletIndex([], 0), -1, '空数组 → -1');
  assert.equal(nthNonEmptyBulletIndex(null, 0), -1, 'null → -1（绝不抛错）');
  assert.equal(nthNonEmptyBulletIndex(undefined, 0), -1, 'undefined → -1');
  assert.equal(nthNonEmptyBulletIndex(full, -1), -1, 'seq<0 → -1');
  assert.equal(nthNonEmptyBulletIndex(full, 1.5), -1, 'seq 非整数 → -1');
  // 兼容多种 bullet 形状：字符串条、{text} 条、空对象条（没 text 当空条跳过）
  assert.equal(nthNonEmptyBulletIndex(['', 'X', 'Y'], 0), 1, '字符串条也跳空：第 0 条非空 → 下标 1');
  assert.equal(nthNonEmptyBulletIndex([{}, { text: 'X' }], 0), 1, '空对象条（无 text）当空跳过 → 第 0 条非空落下标 1');

  // —— 源码门禁·PptEditPanel.vue：要点写回走 nthNonEmptyBulletIndex 换真实下标、越界不写、落到 bullets[idx].text（与表单第 idx 条同一条）——
  const pe = fs
    .readFileSync(new URL('../../frontend/src/components/PptEditPanel.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // onSlideEdit 里按 target.kind 分叉：field 写单值字段（#591 钉过），bullet 走下面这条要点写回
  assert.ok(/target\.kind === 'field'/.test(pe), 'onSlideEdit 要按 target.kind 分叉（单值字段 vs 正文要点）');
  assert.ok(pe.includes('nthNonEmptyBulletIndex(bs, target.seq)'), 'onSlideEdit 要用 nthNonEmptyBulletIndex 把第 seq 条非空要点换成 bullets 真实下标');
  assert.ok(/if \(idx < 0 \|\| idx >= bs\.length\) return/.test(pe), '换算不出 / 越界（idx<0 或超界）宁可不写——绝不误落到别条（§最危险的静默改错）');
  assert.ok(/b\.text = val/.test(pe), '写回 bullets[idx].text（与右侧表单第 idx 条 <input> 同一条·触发 watch 同一重渲路）');

  // —— 源码门禁·PptSlideView.vue：edit 事件抛「原始记号字符串」给外层（外层统一用 pptEditTargetOfSrc 解析，要点/标题同一解析源）——
  const sv = fs
    .readFileSync(new URL('../../frontend/src/components/PptSlideView.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(/edit:\s*\[src: string, text: string\]/.test(sv), 'edit 事件抛原始记号字符串 src（含 bullet:{k}）+文本，解析交给外层同一解析源（绝不在两处各解析各的）');
});

// —— 后台 3D「好了自动发回窗口」（用户 2026-07-10「把耗时较长的 3D 任务做成『后台好了自动发回窗口』，你不用守着等」）——
//    3D 建模动辄几分钟到十几分钟，同步死等任一层超时就报失败还逼用户干等。正解＝对话这一路只建任务立即返回，
//    由扫描器隔段轮询、好了自动投回发起的那条对话。把三条铁律钉死：①台账只存元数据绝不落密钥＋有 48h TTL/上限；
//    ②扫描器状态机（好了送达清账/失败·终态错误·过期如实告知清账/running·瞬时抖动保留再试）；③接线闸（网页对话置
//    asyncDeliver、pending3d 落台账）。谁日后改坏，跑一次 npm test 立刻红。
test('后台 3D·MediaTaskStore：登记/全部/移除/更新/48h TTL/上限淘汰最旧——台账只存元数据、绝不落任何密钥', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mediatask-store-'));
  try {
    const store = new MediaTaskStore(appRoot);
    // 缺 taskId / convId / workspaceKey 任一 → 拒登记（返回 null，绝不留半拉任务）
    assert.equal(store.add({ kind: 'threed', taskId: '', model: 'm', format: 'glb', title: 't', hasImage: false, convId: 'c', workspaceKey: 'w', profileDir: 'p', username: 'u' }), null, '缺 taskId 必拒');
    assert.equal(store.add({ kind: 'threed', taskId: 'T', model: 'm', format: 'glb', title: 't', hasImage: false, convId: '', workspaceKey: 'w', profileDir: 'p', username: 'u' }), null, '缺 convId 必拒');
    assert.equal(store.add({ kind: 'threed', taskId: 'T', model: 'm', format: 'glb', title: 't', hasImage: false, convId: 'c', workspaceKey: '', profileDir: 'p', username: 'u' }), null, '缺 workspaceKey 必拒');

    const t = store.add({ kind: 'threed', taskId: 'TASK-1', model: 'doubao-seed3d', format: 'glb', title: '小猫', hasImage: true, convId: 'conv-A', workspaceKey: 'wsK', profileDir: 'alice/default', username: 'alice' });
    assert.ok(t, '正常登记成功');
    assert.ok(t!.id && t!.id !== 'TASK-1', '内部 id 与平台 taskId 区分开');
    assert.equal(t!.attempts, 0, '初始 attempts=0');
    assert.ok(t!.createdAt > 0, '记建任务时刻（48h TTL 判定用）');

    // 安全红线：落盘文件里绝不出现任何密钥字段（只存任务 id 等元数据；密钥由扫描器实时解析、用完即弃）
    const raw = fs.readFileSync(path.join(appRoot, 'media-tasks.json'), 'utf-8');
    assert.equal(/apikey|api_key|"secret"|"key"\s*:/i.test(raw), false, '台账文件绝不含密钥（只存任务 id/模型名/去哪条对话等元数据）');

    // all / update / remove（幂等）
    assert.equal(store.all().length, 1);
    store.update(t!.id, { attempts: 3, lastError: '限流抖动' });
    const after = store.all()[0];
    assert.equal(after.attempts, 3, 'update 回写 attempts');
    assert.equal(after.lastError, '限流抖动', 'update 回写 lastError');
    store.remove(t!.id);
    assert.equal(store.all().length, 0, '移除后台账为空');
    store.remove(t!.id); // 幂等：再删不抛

    // TTL：刚建的没过期；createdAt 提前到 48h+1min 前 → 判过期
    const fresh: MediaTask = { id: 'x', kind: 'threed', taskId: 'T', model: 'm', format: 'glb', title: 't', hasImage: false, convId: 'c', workspaceKey: 'w', profileDir: 'p', username: 'u', createdAt: Date.now(), attempts: 0 };
    assert.equal(MediaTaskStore.isExpired(fresh), false, '新任务未过期');
    assert.equal(MediaTaskStore.isExpired({ ...fresh, createdAt: Date.now() - TASK_TTL_MS - 60_000 }), true, '超 48h 判过期');

    // 上限淘汰最旧：塞 205 个，只留最后 200，最旧的（B0）被淘汰、最新的（B204）留着
    for (let i = 0; i < 205; i++) store.add({ kind: 'threed', taskId: 'B' + i, model: 'm', format: 'glb', title: 't' + i, hasImage: false, convId: 'c', workspaceKey: 'w', profileDir: 'p', username: 'u' });
    const allTasks = store.all();
    assert.equal(allTasks.length, 200, '超上限只留 200（防长跑堆积撑爆文件）');
    assert.equal(allTasks.some((x) => x.taskId === 'B0'), false, '最旧的被淘汰');
    assert.equal(allTasks.some((x) => x.taskId === 'B204'), true, '最新的留着');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 智能录屏创作系统（C1–C8 的 AI 编排）·/api/studio 接线闸 ——
//   用户 2026-07-13：给 OwlAgent 增加「OwlAgent 智能录屏创作系统」。引擎侧纯算法沉在 studio.py、5 个子命令
//   （studio-cover/poster/subtitle/analyze/edit）已全绿；这里把它们暴露成 5 个后端端点。两条硬红线钉死：
//   ① 安全墙——每个端点都必须 requireAuth + requirePermission('studio')（新加的权限位真受它管、非「点了不顶用」的装饰位，
//      与上方「权限目录零装饰位」闸互为表里）；② 诚实边界——封面/海报没配生图模型、字幕没给来源时如实 400，
//      绝不 spawn 引擎、绝不凭空假装出图/编字幕（与 /image 端点同口径）。
test('录屏创作·/api/studio 接线闸：5 端点登录+studio 权限设防 + 没生图模型/没字幕来源如实 400（不 spawn 不假装）', async () => {
  // ① 源码门禁：5 个端点都必须 requireAuth + requirePermission('studio')（安全墙，绝不裸奔）
  const src = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  for (const ep of ['cover', 'poster', 'subtitle', 'analyze', 'edit']) {
    assert.ok(
      new RegExp(`r\\.post\\('\\/${ep}', requireAuth, requirePermission\\('studio'\\)`).test(src),
      `/api/studio/${ep} 必须 requireAuth + requirePermission('studio')（新权限位真设防）`,
    );
  }

  const { createStudioRouter } = await import('../src/studio/routes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studio-'));
  try {
    const vault = new Vault(dir);
    const models = new ModelStore(dir, vault); // 空配置：没有任何服务商 → buildImageGen 返回 null
    const memory = new MemoryStore(dir);
    const router = createStudioRouter(models, memory);

    // ② 行为·安全墙真拦得住：普通用户没 studio 权限 → 5 端点**整链**跑下来都 403（requirePermission 在 handler 之前中断，绝不 spawn）
    const authNoPerm = { username: 'bob', role: 'user', workspaceKey: 'w', profileDir: 'u-bob', permissions: { studio: false } };
    for (const ep of ['cover', 'poster', 'subtitle', 'analyze', 'edit']) {
      const res = mockRes(authNoPerm);
      runRoute(router, 'post', '/' + ep, { body: {} }, res);
      assert.equal(res.statusCode, 403, `没 studio 权限 /${ep} 必须 403`);
    }

    // ③ 行为·诚实边界：管理员放行、但没配任何生图模型 → 封面/海报 400 友好提示（绝不 spawn、绝不假装出图）
    const authAdmin = { username: 'admin', role: 'admin', workspaceKey: 'w', profileDir: 'default', permissions: {} };
    for (const ep of ['cover', 'poster']) {
      const res = mockRes(authAdmin);
      await callHandler(lastHandlerFor(router, 'post', '/' + ep), { body: { title: '演示视频' } }, res);
      assert.equal(res.statusCode, 400, `没生图模型 /${ep} 必须 400（不 spawn）`);
      assert.match(String((res.body as { error?: string }).error), /生图|模型/, `/${ep} 400 要给「没生图模型」友好提示`);
    }

    // ④ 行为·诚实边界：字幕既没给带时间的 segments、也没给录音+ASR → 400 友好提示（引擎都不必 spawn）
    const resSub = mockRes(authAdmin);
    await callHandler(lastHandlerFor(router, 'post', '/subtitle'), { body: {} }, resSub);
    assert.equal(resSub.statusCode, 400, '字幕没来源必须 400');
    assert.match(String((resSub.body as { error?: string }).error), /字幕|来源|segments/, '字幕 400 要给友好提示');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 「我的录像」三端点接线闸（用户 2026-07-15：录制的记录都存进 OwlAgent 专属文件夹、能在应用内取用）——
//   POST /recordings 存一段录像字节 · GET /recordings 列出「我的录像」· DELETE /recordings?url= 删一段。
//   三条都必须 requireAuth + requirePermission('studio')——录像库是每个用户自己的东西，绝不裸奔、绝不越权。
test('录屏创作·/api/studio/recordings 接线闸：POST 存 / GET 列 / DELETE 删，三端点都 requireAuth + requirePermission(studio)', () => {
  const src = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  for (const verb of ['post', 'get', 'delete']) {
    assert.ok(
      new RegExp(`r\\.${verb}\\('\\/recordings', requireAuth, requirePermission\\('studio'\\)`).test(src),
      `/api/studio/recordings 的 ${verb.toUpperCase()} 必须 requireAuth + requirePermission('studio')（录像库设防、绝不裸奔）`,
    );
  }
  // POST 必须走 saveStream 的 recordings 类目（把录像真的落进专属文件夹、不混进通用 video 输出里）
  assert.ok(/category:\s*'recordings'/.test(src), 'POST /recordings 必须以 category:recordings 落盘（录像存进专属文件夹）');
});

// —— 录屏创作·封面/海报/字幕「AI 处理超时」根治（用户 2026-07-14 真机：智能封面/智能海报/录音转字幕会出现超时失败）——
//   病根：cover/poster/subtitle 这三个 AI 端点调 runEngineStudio 时**漏传了 timeoutMs**，独独吃了默认 180s（3 分钟）
//   ——而引擎自己的内部预算比这更长：生图对异步轮询模型（灵刻等）poll_timeout=max(int(timeout or 0),300)=**300s**、
//   同步生图 HTTP timeout=180s；ASR 每次 socket 收包超时 60s、长录音整体墙钟可达数分钟。后端这把 180s 的铡刀
//   比引擎自己的预算还短/持平 → 引擎还在正常出图/识别，就被后端 child.kill() 掉、回「AI 处理超时」。这正是用户看到的三处「超时失败」。
//   （对照：普通对话 /image 端点根本不设后端铡刀、任由引擎跑到自然收尾，所以同一套生图从没超时——studio 却被 180s 拦腰砍。）
//   根治（对齐本仓既有约定：每个 studio 端点都各按自己的活给足显式 timeoutMs，唯独这三个当初漏给了）：
//     · 封面/海报 → 360000（6 分钟，**严格大于**引擎 300s 异步轮询上限，让引擎内部超时先兜底、后端只当真正的安全网）
//     · 字幕     → 300000（5 分钟，远大于 60s ASR 收包超时，给长录音留足墙钟余量）
//   本闸钉死跨 backend/engine 边界的数值不变量：后端这三处的 cap 必须**严格大于**引擎自己的内部预算——
//   谁把它改回 180s（或调到 ≤ 引擎 300s 轮询上限）立刻红，防「引擎还在出图就被后端 kill」这个病根悄悄回潮。
test('录屏创作·封面/海报/字幕超时根治：三个 AI 端点必须给 runEngineStudio 传够长的 timeoutMs（后端铡刀严格 > 引擎内部预算·绝不半途 kill 掉正在出图/识别的引擎）', async () => {
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // ① 封面/海报共用的 runImage：调 runEngineStudio(subcmd, {...}) 必须显式传 timeoutMs ≥ 360000（不许再吃 180s 默认）
  const runImageBlock = /const runImage[\s\S]*?\n  };/.exec(routesSrc)?.[0] || '';
  assert.ok(runImageBlock, '必须能定位 runImage（封面/海报共用体）');
  const coverTimeout = /runEngineStudio\(\s*subcmd,[\s\S]*?timeoutMs:\s*(\d+)/.exec(runImageBlock);
  assert.ok(coverTimeout, 'runImage 调 runEngineStudio 必须显式传 timeoutMs（封面/海报绝不再吃 180s 默认，否则灵刻等异步生图必被 180s 铡刀砍在半途）');
  assert.ok(Number(coverTimeout[1]) >= 360000, `封面/海报 timeoutMs 必须 ≥360000（6 分钟·严格大于引擎 300s 异步轮询上限），实际=${coverTimeout?.[1]}`);

  // ② 字幕 /subtitle：调 runEngineStudio('studio-subtitle', ...) 必须显式传 timeoutMs ≥ 300000（长录音识别绝不再吃 180s 默认）
  const subCall = /runEngineStudio\(\s*'studio-subtitle',[\s\S]*?\{[\s\S]*?\}\s*\)/.exec(routesSrc)?.[0] || '';
  assert.ok(subCall, "必须能定位 /subtitle 对 runEngineStudio('studio-subtitle') 的调用");
  const subTimeout = /timeoutMs:\s*(\d+)/.exec(subCall);
  assert.ok(subTimeout, "/subtitle 调 runEngineStudio('studio-subtitle') 必须显式传 timeoutMs（长录音识别绝不再吃 180s 默认）");
  assert.ok(Number(subTimeout[1]) >= 300000, `字幕 timeoutMs 必须 ≥300000（5 分钟），实际=${subTimeout?.[1]}`);

  // ③ 跨 backend/engine 边界不变量（本 bug 的病根本身）：后端封面/海报的 cap（毫秒÷1000＝秒）必须**严格大于**引擎生图的内部预算，
  //    否则引擎还在正常轮询出图就被后端 kill。引擎的异步轮询下限从 image.py 真读出来（谁把引擎那 300 调大也会被这条逼着一起抬）。
  const imageSrc = fs.readFileSync(new URL('../../../engine/owlagent_engine/image.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const pollFloor = /poll_timeout=max\(int\(timeout or 0\),\s*(\d+)\)/.exec(imageSrc);
  assert.ok(pollFloor, '引擎 image.py 必须有异步轮询下限 poll_timeout=max(int(timeout or 0), N)（灵刻异步生图的内部预算）');
  const engineBudgetS = Number(pollFloor[1]); // 300
  assert.ok(
    Number(coverTimeout[1]) / 1000 > engineBudgetS,
    `后端封面/海报 cap（${Number(coverTimeout?.[1]) / 1000}s）必须严格大于引擎异步轮询预算（${engineBudgetS}s），否则引擎还在出图就被后端 kill（这正是三处「超时失败」的病根）`,
  );
});

test('录屏创作·智能海报自定义提示词：runImage 必须把 body.custom 透传进 runEngineStudio 载荷（用户：按钮下方自填提示词·完全按它定制背景海报）', () => {
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const runImageBlock = /const runImage[\s\S]*?\n  };/.exec(routesSrc)?.[0] || '';
  assert.ok(runImageBlock, '必须能定位 runImage（封面/海报共用体）');
  // custom 必须进 runEngineStudio 的第二个参数对象（否则引擎 cmd_studio_poster 读不到用户自填提示词）。
  assert.ok(/custom:\s*body\.custom/.test(runImageBlock),
    'runImage 必须把 body.custom 透传给引擎（智能海报「完全按自定义提示词生成」的接缝，漏了就等于没接）');
});

// —— 录屏创作·智能海报把 LOGO 当「独立画中画」下发（用户 2026-07-17：LOGO 不烧进背景图·作可移动可缩放的画中画）——
//   接线钉死：① routes.ts 从 brand-style 引入 resolveBrandLogo ② 只在 subcmd==='studio-poster' 分支取 LOGO（封面绝不带·LOGO 已烧进封面设计）
//   ③ 取到就塞进回给前端的 payload.logo。漏任一环，前端就拿不到 LOGO 原字节、海报又回到「LOGO 烧死在背景里没法挪」的老样子。
test('录屏创作·智能海报把 LOGO 当独立画中画下发：runImage 仅在海报分支 resolveBrandLogo 并塞进 payload.logo（封面不带·用户：LOGO 不烧进背景图·作可移动可缩放画中画）', () => {
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import\s*\{[^}]*\bresolveBrandLogo\b[^}]*\}\s*from\s*['"]\.\.\/chat\/brand-style\.js['"]/.test(routesSrc),
    'routes.ts 必须从 brand-style 引入 resolveBrandLogo（海报 LOGO 画中画的字节来源，与 resolveBrandStyle 同一条路）');
  const runImageBlock = /const runImage[\s\S]*?\n  };/.exec(routesSrc)?.[0] || '';
  assert.ok(runImageBlock, '必须能定位 runImage（封面/海报共用体）');
  // 只有海报分支取 LOGO（封面共用同一体、绝不能也带 LOGO——封面 LOGO 已在生图里烧进设计）。
  assert.ok(/subcmd === 'studio-poster'[\s\S]{0,240}resolveBrandLogo\(memory,\s*media,\s*workspaceKey\)/.test(runImageBlock),
    'runImage 必须仅在 subcmd===studio-poster 分支调用 resolveBrandLogo(memory, media, workspaceKey)（封面不取·海报才把 LOGO 当独立画中画）');
  // 取到就塞进回前端的 payload（前端据此把 LOGO 拼成可移动可缩放的画中画素材叠上）。
  assert.ok(/payload\.logo\s*=\s*logo/.test(runImageBlock),
    'runImage 取到 LOGO 后必须塞进 payload.logo（漏了前端就拿不到 LOGO 原字节·海报又回到 LOGO 烧死在背景里的老样子）');
});

// —— 录屏创作·智能海报把「AI 通读全片凝练的主标题」回给前端（用户 2026-07-17：标题由 AI 通读全片总结）——
//   生图模型画中文字偶尔糊，用户光看海报图未必认得清 AI 到底把这条视频总结成了什么标题——故把这个干净的标题文字随海报结果回给前端明确显示。
//   接线钉死三环：① 引擎 image 事件带 title（引擎侧另有 test_studio_cli 真跑门禁），② engine-run 从 image 事件接住 ev.title→studioResult.title 并在收尾带出，
//   ③ routes.ts 仅海报分支把 out.title 塞进 payload.title。漏任一环，前端就拿不到那个干净标题、回到「只画进图里·糊了也看不清」。
test('录屏创作·智能海报把 AI 凝练的主标题回给前端：engine-run 从 image 事件接住 title 并带出、runImage 仅海报分支塞进 payload.title（用户 2026-07-17：标题由 AI 通读全片总结）', () => {
  const erSrc = readEngineRunSrc().replace(/\r\n/g, '\n');
  // ① StudioResult 带可选 title 字段（海报 image 事件带回的 AI 主标题落它）。
  assert.ok(/interface StudioResult\s*\{[\s\S]*?\btitle\?:\s*string/.test(erSrc),
    'StudioResult 必须有可选 title 字段（承接海报 image 事件带回的 AI 主标题）');
  // ② 处理 image 事件时若带 title 就接住进 studioResult.title（漏了标题就丢在引擎侧）。
  assert.ok(/ev\.type === 'image'[\s\S]{0,200}ev\.title[\s\S]{0,60}studioResult\.title\s*=\s*ev\.title/.test(erSrc),
    'engine-run 处理 image 事件时必须把 ev.title 接住进 studioResult.title');
  // ③ 收尾（有图/有 data 分支）把 studioResult.title 一并 resolve 出去（否则 finish 丢字段·routes 拿不到）。
  assert.ok(/images:\s*studioResult\.images,\s*data:\s*studioResult\.data,\s*status:\s*studioResult\.status,\s*title:\s*studioResult\.title/.test(erSrc),
    'engine-run 收尾必须把 studioResult.title 一并带出');
  // ④ routes.ts 把 out.title 塞进 payload.title（海报与剪辑器智能封面都带——封面也让 AI 通读全片凝练标题·用户 2026-07-20）；LOGO 仅海报分支（封面 LOGO 烧进设计里·零回归）。
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const runImageBlock = /const runImage[\s\S]*?\n  };/.exec(routesSrc)?.[0] || '';
  assert.ok(/payload\.title\s*=\s*out\.title\.trim\(\)/.test(runImageBlock),
    'runImage 必须把 out.title 塞进 payload.title（漏了前端就拿不到 AI 凝练的标题）');
  const logoBlock = /payload\.logo/.test(runImageBlock) && /subcmd === 'studio-poster'\)\s*\{[^}]*payload\.logo/.test(runImageBlock);
  assert.ok(logoBlock, 'LOGO 仍仅海报分支回发（封面的 LOGO 已烧进封面设计里·零回归）');
});

// —— 品牌 LOGO 原字节下发口径（resolveBrandLogo·智能海报画中画的字节来源）——
//   与 resolveBrandStyle 取 LOGO 同一条路（memory.getBrandStyle → logos[0] → media 反解回磁盘字节），只是额外带 mime（前端拼 data URL / 导出按 ext 交 ffmpeg 要它）。
//   钉死：主题开+有 LOGO → {b64,mime} 且 b64 无损解回原始 PNG 字节；主题关 / 没 LOGO / 无 media → 一律 null（前端据此就不叠 LOGO 画中画·海报照常出）。
test('模块E·品牌 LOGO 原字节下发（resolveBrandLogo）：主题开+有LOGO→{b64,mime:image/png}且无损解回原字节 / 主题关→null / 无LOGO→null / 无media→null', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-brand-logo-bytes-'));
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-brand-logo-bytes-media-'));
  try {
    const { resolveBrandLogo } = await import('../src/chat/brand-style.js');
    const store = new MemoryStore(dir);
    const media = new MediaStore(mediaDir);
    const ws = 'ws';

    // ① 主题关（出厂默认）→ null：海报不叠 LOGO 画中画（品牌未开）。
    assert.equal(resolveBrandLogo(store, media, ws), null, '默认（主题关）→ 不下发 LOGO');

    // ② 主题开但没上传 LOGO → null（没 LOGO 可叠）。
    store.setBrandStyle(ws, { enabled: true });
    assert.equal(resolveBrandLogo(store, media, ws), null, '主题开但无 LOGO → null');

    // ③ 主题开 + 上传标准 PNG LOGO → { b64, mime:'image/png' }，且 b64 无损解回原始字节。
    const png = brandTestPng(6);
    const router = createMemoryRouter(store, media);
    const rLogo = mockRes({ username: 'u', profileDir: 'u-prof', workspaceKey: ws, role: 'user', permissions: { memory: true } });
    runRoute(router, 'post', '/brand-style/logo', { body: { dataUrl: `data:image/png;base64,${png.toString('base64')}`, name: 'logo.png' } }, rLogo);
    assert.equal(rLogo.statusCode, 200, 'LOGO 上传成功');
    const got = resolveBrandLogo(store, media, ws);
    assert.ok(got && typeof got.b64 === 'string' && got.b64.length > 0, '主题开+有 LOGO → 返回 {b64,...}');
    assert.equal(got!.mime, 'image/png', 'PNG LOGO → mime=image/png（前端据此拼 data URL·导出按 ext 交 ffmpeg）');
    assert.ok(Buffer.from(got!.b64, 'base64').equals(png), 'b64 无损解回原始 LOGO 字节（前端画中画即所配 LOGO）');

    // ④ 无 media 注入 → null（拿不到磁盘字节·绝不阻断·海报照常出）。
    assert.equal(resolveBrandLogo(store, undefined, ws), null, '无 media → null');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
});

// —— 录屏创作·录音转字幕补齐「逐句时间轴」（用户 2026-07-14「继续优化录屏创作」）——
//   现状病根：智能字幕的录音口只取火山识别的**整段文字**，前端还挂着「逐句带时间的字幕正在接入中」的白条——
//   可火山极速识别本就带 show_utterances=True、每句都回 start_time/end_time（毫秒），这份时间被 _extract_asr_text 丢了。
//   根治（5g·从源头把已有的时间捞回来，不新造轮子）：volcvoice 增纯函数 segments_from_asr_result（从 result.utterances[]
//   取 {start,end,text}，绝不编造时间）+ recognize_with_timing（回 (整段文字, segments)）；recognize() 合同不变仍只回 str
//   （cmd_asr 文本口零回归）。cmd_studio_subtitle 的录音分支改走 recognize_with_timing：拿到逐句时间→和「带时间 segments」
//   **同一条排版管道**出 cues+SRT+VTT；拿不到→仍诚实回退整段文字。前端有 cues 就出逐句预览+SRT/VTT 下载、撤掉「正在接入中」。
//   本闸钉死接线不被静默改回：① 引擎三个符号在位且 recognize 仍在（合同没被改签名）② 录音分支真的用 recognize_with_timing
//   （谁改回旧 recognize 就丢了时间轴）③ 前端不再挂「正在接入中」这句已兑现的承诺。
test('录屏创作·录音转字幕补齐逐句时间轴：引擎把火山已有的 utterances 时间捞回来（segments_from_asr_result + recognize_with_timing），录音分支真走带时间口、recognize 合同不变，前端撤掉「正在接入中」', () => {
  const volcSrc = fs.readFileSync(new URL('../../../engine/owlagent_engine/volcvoice.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/def\s+segments_from_asr_result\s*\(/.test(volcSrc), 'volcvoice 必须有纯函数 segments_from_asr_result（从 result.utterances[] 取逐句 {start,end,text}，绝不编造时间）');
  assert.ok(/def\s+recognize_with_timing\s*\(/.test(volcSrc), 'volcvoice 必须有 recognize_with_timing（回 (整段文字, segments) 供智能字幕排逐句时间轴）');
  assert.ok(/def\s+recognize\s*\(/.test(volcSrc), 'volcvoice.recognize 必须仍在（cmd_asr 文本口的合同不变——只回 str）');
  // recognize 与 recognize_with_timing 共用识别内核（避免两套逻辑漂移）——recognize 必须从带时间的内核取文字（[0] 或直接返回 text）。
  assert.ok(/def\s+_recognize_ws\s*\(/.test(volcSrc), 'volcvoice 必须保留统一识别内核 _recognize_ws（两口共用，绝不各写一套）');

  const cliSrc = readCliSrc();
  const subFn = /def\s+cmd_studio_subtitle\s*\([\s\S]*?\n(?=def\s)/.exec(cliSrc)?.[0] || '';
  assert.ok(subFn, '必须能定位 cmd_studio_subtitle');
  assert.ok(/recognize_with_timing\s*\(/.test(subFn), 'cmd_studio_subtitle 录音分支必须走 recognize_with_timing（拿回逐句时间轴；谁改回旧 recognize 就丢了时间轴，字幕退化成整段文字）');

  const panelSrc = fs.readFileSync(new URL('../../../apps/frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!/逐句带时间的字幕正在接入中/.test(panelSrc), '前端字幕面板不许再挂「逐句带时间的字幕正在接入中」——这份承诺已在本轮兑现（录音也能出逐句时间轴），留着就是虚假宣传');
  assert.ok(/\.srt|SRT/.test(panelSrc) && /\.vtt|VTT/.test(panelSrc), '前端字幕面板应能下载 SRT/VTT（有逐句时间轴时）');
});

// —— 录屏创作·把字幕「烧进视频」出成片（用户 2026-07-14「继续优化录屏创作」；承接上一轮的逐句时间轴）——
//   有了逐句时间轴（上一闸），下一步就是把这份字幕硬烧进画面——录完屏一键出带硬字幕的成片（发出去到处能播、不依赖播放器挂外挂字幕）。
//   全在本机 ffmpeg 的 subtitles 滤镜（libass）做，无大模型、不联网：视频原始字节走 octet-stream 边收边写盘（保住 4GB 流式上限、
//   不进内存），字幕 SRT 太大塞不进查询串（Node 请求行上限 ~16KB），故走**请求体首行的一行 JSON 头**（{"srt":…}\n<视频字节>）——
//   既不截断字幕又不把视频读进内存。引擎 burn_subtitles 拿 {srcPath,outPath,srtPath} 真跑 ffmpeg -vf subtitles=…:force_style=…；
//   缺视频/缺字幕/空字幕/ffmpeg 缺失/读不出/编码失败都各自诚实原因、绝不产没字幕或半截的假成片。
//   本闸钉死整条接线不被静默改回：引擎两符号在位 + CLI 子命令注册 + 后端 subcmd 联合含 studio-burn + /subtitle-burn 路由
//   （流式收视频·首行 JSON 头取 SRT·空体先 400·4GB 上限）+ 前端 api 与面板 UI 在位且不挂虚假「敬请期待」。
test('录屏创作·把字幕烧进视频：引擎 burn_subtitles + subtitles 滤镜，CLI/后端/前端整条接线在位（首行 JSON 头带 SRT·流式收视频·诚实兜底），出带硬字幕的成片', () => {
  const cutSrc = readScreencutSrc().replace(/\r\n/g, '\n');
  assert.ok(/def\s+burn_subtitles\s*\(/.test(cutSrc), 'screencut 必须有 burn_subtitles（拿视频+SRT，用 ffmpeg subtitles 滤镜把字幕硬烧进画面）');
  assert.ok(/def\s+build_subtitles_filter\s*\(/.test(cutSrc), 'screencut 必须有纯函数 build_subtitles_filter（拼 subtitles=…:force_style=… 滤镜串，可离线门禁）');
  assert.ok(/subtitles=/.test(cutSrc) && /force_style/.test(cutSrc), '烧字幕的滤镜必须是 subtitles=…:force_style=…（libass 硬烧）');
  // —— 对外成品防侵权红线（用户 2026-07-14）——
  //   烧字幕会把字形烤进「发出去/公开播放」的视频像素里，用**需版权授权的非商用系统字体**（如微软雅黑/Microsoft YaHei）＝侵权。
  //   本闸钉死：字幕字体只能是开源可商用字体（思源黑体 / Noto Sans SC，SIL OFL），screencut/studio 里绝不许再出现雅黑字样，
  //   且必须随包内置（_bundled_subtitle_font）+ fontsdir 喂给 libass，任何机器上都用这份安全字体、不依赖系统装没装。
  assert.ok(/_ASS_FONT\s*=\s*["']Noto Sans SC["']/.test(cutSrc), '字幕烧录字体必须是开源可商用的 Noto Sans SC（思源黑体），绝不用需授权的雅黑');
  assert.ok(!/Microsoft YaHei|微软雅黑|YaHei/i.test(cutSrc), 'screencut 绝不许再出现微软雅黑/YaHei（对外成品会侵权）——烧字幕字体已改思源黑体');
  assert.ok(/def\s+_bundled_subtitle_font\s*\(/.test(cutSrc), 'screencut 必须有 _bundled_subtitle_font（定位随包内置的合规字体，不依赖系统装没装）');
  assert.ok(/fontsdir=/.test(cutSrc), '烧字幕必须能挂 fontsdir（把随包内置的合规字体喂给 libass·相对目录避开盘符冒号转义）');
  const studioCoreSrc = readStudioCoreSrc().replace(/\r\n/g, '\n');
  assert.ok(/BRAND_FONT\s*=\s*["']Noto Sans SC["']/.test(studioCoreSrc), '字幕默认字体 BRAND_FONT 也必须是合规字体（与 screencut 烧字幕口径一致）');
  assert.ok(!/Microsoft YaHei|微软雅黑|YaHei/i.test(studioCoreSrc), 'studio 绝不许再出现微软雅黑/YaHei（字幕/海报是对外成品）');

  const cliSrc = readCliSrc();
  assert.ok(/def\s+cmd_studio_burn\s*\(/.test(cliSrc), 'cli 必须有 cmd_studio_burn（读 {srcPath,outPath,srtPath} 调 screencut.burn_subtitles）');
  assert.ok(/add_parser\(\s*["']studio-burn["']/.test(cliSrc), 'cli 必须注册 studio-burn 子命令');
  assert.ok(/set_defaults\(func=(?:_c\.)?cmd_studio_burn\)/.test(cliSrc), 'studio-burn 必须挂到 cmd_studio_burn');

  const runSrc = fs.readFileSync(new URL('../../../apps/backend/src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-burn'/.test(runSrc), 'engine-run 的 studio subcmd 联合类型必须含 studio-burn（否则后端调不到）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/r\.post\(\s*['"]\/subtitle-burn['"]/.test(routesSrc), '后端必须有 /subtitle-burn 路由');
  const burnRoute = /r\.post\(\s*['"]\/subtitle-burn['"][\s\S]*?\n {2}\}\);/.exec(routesSrc)?.[0] || '';
  assert.ok(burnRoute, '必须能定位 /subtitle-burn 路由体');
  assert.ok(/'studio-burn'/.test(burnRoute), '/subtitle-burn 必须调引擎 studio-burn');
  assert.ok(/srtPath/.test(burnRoute), '/subtitle-burn 必须把字幕落成文件、以 srtPath 传给引擎');
  assert.ok(/MAX_BYTES/.test(burnRoute) && /4 \* 1024 \* 1024 \* 1024/.test(burnRoute), '/subtitle-burn 必须保住 4GB 流式上限（和其它视频口一致·别把视频读进内存）');
  assert.ok(/status\(400\)/.test(burnRoute), '/subtitle-burn 必须在收到空视频/坏请求时先 400（别白收一大坨再假装）');
  // 字幕走请求体首行 JSON 头（而非查询串——SRT 会超 ~16KB 请求行上限被截断）：路由体里要能看出它从首个换行前解析 SRT
  assert.ok(/0x0A|\\n|charCodeAt|indexOf\(\s*10\s*\)|首行|头行|header/i.test(burnRoute), '/subtitle-burn 必须从请求体首行 JSON 头取 SRT（不塞查询串·防长字幕被截断）');

  const apiSrc = fs.readFileSync(new URL('../../../apps/frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+async\s+function\s+studioBurnSubtitles/.test(apiSrc), '前端 api/studio 必须导出 studioBurnSubtitles');
  assert.ok(/subtitle-burn/.test(apiSrc), '前端 api 必须打 /api/studio/subtitle-burn');

  const panelSrc = fs.readFileSync(new URL('../../../apps/frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/studioBurnSubtitles/.test(panelSrc), '前端面板必须真调 studioBurnSubtitles（烧字幕按钮不是死控件）');
  assert.ok(/烧进视频|烧字幕|烧录字幕/.test(panelSrc), '前端面板必须有「把字幕烧进视频」的入口文案');
  assert.ok(!/敬请期待|即将上线|正在接入中/.test(panelSrc), '烧字幕入口不许挂虚假「敬请期待/即将上线」——要么真能烧要么别摆这个控件');
});

// —— 录屏创作·一键自动字幕「该抽哪一路视频的声音」（用户 2026-07-17 定的规则，取代老的「猜哪路有讲解」）——
//    规则：① 用户在下方轨道**选中了某个视频片段** → 就抽**那个视频**的音（指哪打哪·想识别哪路点一下那路即可）；
//         ② **没选中任何视频**（没选 / 选的是字幕）→ 抽**时间线上所有视频**的音（含画中画/摄像头轨），一并交服务端 amix **混合**识别——
//            这样双轨录制里「讲解录在摄像头轨、屏幕轨只有系统声」也照样识别得到（把两路一起混进去·人声一定在里头）。
//    病根（老 pickSubtitleAudioUrl 只按 camHasAudio 猜一路）：摄像头轨有没有麦克风声这个标在「打开老工程」时未知，一旦猜回屏幕轨那条没人声的音→「明明在讲话却识别不出」。
//    本闸钉死三处：① 纯函数 resolveSubtitleAudioSources 各组合真跑；② StudioEditor 的 doAutoSubtitle 真用它（选中→那路·没选→全部混）取音源；③ 海报转录也用它（null 选择＝抽所有视频）。
test('录屏创作·一键自动字幕该抽哪一路：resolveSubtitleAudioSources 纯函数（选中某视频→抽它·没选→抽所有视频含画中画去重）+ doAutoSubtitle/海报转录真用它取音源', async () => {
  // ① 纯函数：解析出「该送去识别的一串音源地址」（zero-DOM·tsx 直接执行）
  const T = await import('../../frontend/src/utils/timeline.js');
  const resolve = T.resolveSubtitleAudioSources as unknown as (
    project: { canvas: unknown; tracks: Array<{ id: string; kind: string; clips: Array<{ id: string; materialId: string; start: number; duration: number; inPoint: number; text?: string }> }> },
    selectedClipId: string | null,
    materials: ReadonlyArray<{ id: string; name: string; kind: string; url?: string; hasAudio?: boolean }>,
  ) => string[];

  const mats = [
    { id: 'm-screen', name: '屏幕', kind: 'video', url: 'blob:screen' },
    { id: 'm-cam', name: '摄像头', kind: 'video', url: 'blob:cam' },
  ];
  const canvas = { width: 1920, height: 1080, background: '#000' };
  const project = {
    canvas,
    tracks: [
      { id: 'v0', kind: 'video', clips: [{ id: 'c-screen', materialId: 'm-screen', start: 0, duration: 10, inPoint: 0 }] },
      { id: 'v1', kind: 'video', clips: [{ id: 'c-cam', materialId: 'm-cam', start: 0, duration: 10, inPoint: 0 }] },
      { id: 't0', kind: 'text', clips: [{ id: 'c-sub', materialId: '', start: 0, duration: 2, inPoint: 0, text: '你好' }] },
    ],
  };

  // 选中屏幕那段视频 → 只抽它（指哪打哪·这就是新规则的正解）
  assert.deepStrictEqual(resolve(project, 'c-screen', mats), ['blob:screen'], '选中某个视频→只抽那个视频的音');
  // 选中画中画（摄像头）那段视频 → 抽画中画那路（含摄像头轨）
  assert.deepStrictEqual(resolve(project, 'c-cam', mats), ['blob:cam'], '选中画中画视频→抽画中画那路（摄像头轨也能抽）');
  // 没选中 → 抽时间线上所有视频（去重·保序），交服务端混音识别
  assert.deepStrictEqual(resolve(project, null, mats), ['blob:screen', 'blob:cam'], '没选中→抽所有视频（含画中画）交混音识别');
  // 选中的是字幕片段（text 轨没有音源）→ 按「没选视频」抽所有视频
  assert.deepStrictEqual(resolve(project, 'c-sub', mats), ['blob:screen', 'blob:cam'], '选中的是字幕片段→按「没选视频」抽所有视频');
  // 用户 2026-07-17 真机坑「明明有人说话却报抽取音频失败」修复：选中的那段「确定没有声音」（hasAudio===false·常见于只录了屏幕、
  //   讲解声其实录在另一条摄像头/麦克风轨）→ 绝不单抽这条静音轨（抽出来必然空、白白报失败），而是落到「抽所有视频」把人声混进来。
  const matsSilent = [
    { id: 'm-screen', name: '屏幕', kind: 'video', url: 'blob:screen', hasAudio: false },
    { id: 'm-cam', name: '摄像头', kind: 'video', url: 'blob:cam', hasAudio: true },
  ];
  assert.deepStrictEqual(resolve(project, 'c-screen', matsSilent), ['blob:screen', 'blob:cam'], '选中的屏幕轨确定没声(hasAudio=false)→不单抽它·改抽所有视频把讲解声混进来');
  assert.deepStrictEqual(resolve(project, 'c-cam', matsSilent), ['blob:cam'], '选中的摄像头轨有声(hasAudio=true)→尊重「选中即抽那个」');
  // hasAudio 未知（undefined·打开的本机文件没探过音轨）→ 仍尊重「选中即抽那个」（未知不据以瞎改音源·真抽不到时靠 doAutoSubtitle 自动兜底改抽全部）
  assert.deepStrictEqual(resolve(project, 'c-screen', mats), ['blob:screen'], '选中的这段有无声音未知(undefined)→仍单抽它（未知不瞎改）');
  // 同一素材被多个片段引用 → 去重（同一路音只送一次·别重复识别）
  const dupProj = { canvas, tracks: [{ id: 'v0', kind: 'video', clips: [
    { id: 'a', materialId: 'm-screen', start: 0, duration: 5, inPoint: 0 },
    { id: 'b', materialId: 'm-screen', start: 5, duration: 5, inPoint: 0 },
  ] }] };
  assert.deepStrictEqual(resolve(dupProj, null, mats), ['blob:screen'], '同素材多片段→去重（同一路音只送一次）');
  // 一条视频都没有 → 空数组（上层据此如实提示，绝不硬凑）
  const noVid = { canvas, tracks: [project.tracks[2]] };
  assert.deepStrictEqual(resolve(noVid, null, mats), [], '一条视频都没有→空数组（上层据此如实提示）');

  // ② 接线：doAutoSubtitle 必须走「保留片段混音规格」（buildAutoSubMixSpec 折切片清单 + mixSpec 交服务端切片定时混音）——
  //   旧「整源混合+按底轨重映射」会漏别轨人声、留已删段字幕（用户 2026-07-22 双坑同根·已弃用）
  const editor = readStudioEditorSrc();
  assert.ok(
    /import\s*\{[\s\S]*?resolveSubtitleAudioSources[\s\S]*?\}\s*from\s*'\.\.\/utils\/timeline'/.test(editor),
    'StudioEditor 应从 utils/timeline 引入 resolveSubtitleAudioSources——「该抽哪一路视频声音」的单一可信来源（海报转录等处仍用）',
  );
  const autosubFn = (editor.match(/async function doAutoSubtitle\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(autosubFn, '必须能定位 doAutoSubtitle 函数体');
  assert.ok(
    /buildAutoSubMixSpec\(project\.value,\s*materials\.value/.test(autosubFn) && /mixSpec: specUp/.test(autosubFn) && /studioAutoSubtitle\(blobs/.test(autosubFn),
    'doAutoSubtitle 必须按保留片段混音规格切片识别（选中→那一段·没选→全时间线保留片段）',
  );
  // 用户 2026-07-17 真机坑兜底：选中的那路抽不出声音（extract_failed）时，自动改用「时间线上全部保留片段」混起来再识别一次——绝不因选中一条静音轨就报失败
  assert.ok(
    /r\.reason\s*===\s*'extract_failed'\s*&&\s*selId/.test(autosubFn) && /r = await run\(null\)/.test(autosubFn),
    'doAutoSubtitle 抽不到声音(extract_failed)时必须兜底改用全时间线保留片段再识别一次（用户 2026-07-17 真机：选中静音的屏幕轨也能识别到摄像头轨的讲解）',
  );
  assert.ok(
    !/fetch\(activeSrcUrl\.value\)/.test(autosubFn),
    'doAutoSubtitle 绝不能再 fetch(activeSrcUrl.value)——那正是「双轨录制识别错音源」的老病根',
  );
  assert.ok(!/subtitleAudioUrl/.test(editor), 'StudioEditor 绝不能再留 subtitleAudioUrl（老的猜一路音源已被 resolveSubtitleAudioSources 取代·别留死代码）');

  // ③ 海报转录也走同一取音源规则（null 选择＝抽所有视频·把整条视频的讲解都拿去转录当海报依据）
  const posterFn = (editor.match(/async function transcribeMainAudioForPoster\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(posterFn, '必须能定位 transcribeMainAudioForPoster 函数体');
  assert.ok(
    /resolveSubtitleAudioSources\(project\.value,\s*null,\s*materials\.value\)/.test(posterFn),
    'transcribeMainAudioForPoster 必须用 resolveSubtitleAudioSources(project.value, null, materials.value)——没选中时抽所有视频转录（与自动字幕同一套取音源规则）',
  );
});

// —— 录屏创作·左侧「文本」改名「字幕」并做成字幕枢纽（用户 2026-07-16：文本改名字幕·可单独/批量加字幕·一键自动字幕搬到这里）——
//    ① 单独添加一段字幕（addTextAtPlayhead）；② 批量添加所有字幕——整段讲解词按视频总时长「自动剪切分段」（splitScriptIntoCues）；
//    ③ 一键自动字幕从「快捷处理·声音处理」搬到字幕面板（原位置删掉·绝不留两处）。
//    本闸钉死：批量分段纯函数各行为真跑 + StudioEditor 四处接线（页签改名·引入·批量函数用它·自动字幕只此一处且声音处理里删净）。
test('录屏创作·字幕枢纽：批量添加所有字幕按时长自动分段（splitScriptIntoCues 纯函数）+「文本→字幕」改名/一键自动字幕搬家（原位置删净）', async () => {
  // ① 断句纯函数：按中文句末标点 / 换行断句·标点留句尾·空句丢弃·没标点整段一句绝不丢字
  const T = await import('../../frontend/src/utils/timeline.js');
  const seg = T.splitScriptIntoSegments as (s: string) => string[];
  assert.deepStrictEqual(seg('你好！世界？'), ['你好！', '世界？'], '按中文句末标点断句·标点留句尾');
  assert.deepStrictEqual(seg('第一句\n第二句'), ['第一句', '第二句'], '换行硬断句');
  assert.deepStrictEqual(seg('没有标点的一整句话'), ['没有标点的一整句话'], '没标点→整段当一句·绝不丢字');
  assert.deepStrictEqual(seg('  多余空白。  '), ['多余空白。'], '每句 trim·空句丢弃');

  // ② 「批量添加所有字幕，会根据时长自动剪切分段」：按每句字数占比把 [0,total] 切成一段接一段、铺满总时长
  const cut = T.splitScriptIntoCues as (s: string, total: number) => { start: number; end: number; text: string }[];
  const cues = cut('一二三。四五六七八九。', 10);
  assert.strictEqual(cues.length, 2, '两句→两段');
  assert.strictEqual(cues[0].start, 0, '首句从 0 开始');
  assert.strictEqual(cues[cues.length - 1].end, 10, '末句结尾精确钉在总时长（无浮点漂移）');
  assert.ok(Math.abs(cues[0].end - cues[1].start) < 1e-9, '句与句首尾相接·无缝无叠');
  assert.ok((cues[1].end - cues[1].start) > (cues[0].end - cues[0].start), '长句（7字）比短句（4字）停留更久·按字数占比分配');
  for (const c of cues) assert.ok(c.end > c.start, '每段时长>0·绝不倒挂 / 空段');
  const span = cues.reduce((a, c) => a + (c.end - c.start), 0);
  assert.ok(Math.abs(span - 10) < 1e-9, '所有字幕段加起来正好铺满总时长');
  // 三句：逐句都要首尾相接
  const cues3 = cut('甲。乙乙。丙丙丙。', 12);
  assert.strictEqual(cues3.length, 3, '三句→三段');
  assert.strictEqual(cues3[0].start, 0);
  assert.strictEqual(cues3[2].end, 12, '末句钉在总时长');
  for (let i = 1; i < cues3.length; i++) assert.ok(Math.abs(cues3[i].start - cues3[i - 1].end) < 1e-9, '逐句首尾相接·铺满');
  // 边界：空 / 纯空白 / 没时长（0 或负）→ 返回 []（如实提示·绝不建空轨 / 倒挂段）
  assert.deepStrictEqual(cut('', 10), [], '空文本→不分段');
  assert.deepStrictEqual(cut('   \n  ', 10), [], '纯空白→不分段');
  assert.deepStrictEqual(cut('有字但没时长', 0), [], '总时长 0→不分段（绝不建空轨）');
  assert.deepStrictEqual(cut('有字但没时长', -5), [], '总时长负→不分段');

  // ③ 接线：StudioEditor 四处必须在位，防被静默改回
  const editor = readStudioEditorSrc();
  // 3.1 左侧图标栏改名「字幕」，不再叫「文本」
  assert.ok(/key:\s*'字幕'/.test(editor) && /activeTool === '字幕'/.test(editor), '左侧页签必须改名为「字幕」（RAIL + 面板 v-else-if 都要用「字幕」）');
  assert.ok(!/key:\s*'文本'/.test(editor) && !/activeTool === '文本'/.test(editor), '旧「文本」页签名必须删净·绝不新旧并存');
  // 3.2 引入批量分段纯函数
  assert.ok(
    /import\s*\{[\s\S]*?splitScriptIntoCues[\s\S]*?\}\s*from\s*'\.\.\/utils\/timeline'/.test(editor),
    'StudioEditor 应从 utils/timeline 引入 splitScriptIntoCues——「按时长自动分段」的单一可信来源',
  );
  // 3.3 addAllSubtitles 真按视频总时长分段并落成字幕轨
  const addAllFn = (editor.match(/function addAllSubtitles\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(addAllFn, '必须能定位 addAllSubtitles 函数体');
  assert.ok(/splitScriptIntoCues\(/.test(addAllFn), 'addAllSubtitles 必须调 splitScriptIntoCues（按时长自动剪切分段）');
  assert.ok(/timelineTotal\.value/.test(addAllFn), 'addAllSubtitles 必须按视频总时长（timelineTotal）铺满字幕');
  assert.ok(/addSubtitleTrack\(/.test(addAllFn), 'addAllSubtitles 必须用 addSubtitleTrack 落成可逐句编辑的字幕轨（与自动字幕同一套编辑逻辑）');
  // 3.4 一键自动字幕只此一处：搬到字幕面板、「声音处理」类目里删净
  const autosubClicks = (editor.match(/@click="doAutoSubtitle"/g) || []).length;
  assert.strictEqual(autosubClicks, 1, '一键自动字幕按钮只能有一处（搬到字幕面板·绝不新旧两处）');
  const subPanel = (editor.match(/activeTool === '字幕'[\s\S]*?<\/template>/) || [''])[0];
  assert.ok(subPanel, '必须能定位「字幕」面板块');
  assert.ok(/@click="addTextAtPlayhead"/.test(subPanel), '字幕面板要有「添加一段字幕」');
  assert.ok(/@click="addAllSubtitles"/.test(subPanel) && /v-model="batchSubText"/.test(subPanel), '字幕面板要有「批量添加所有字幕」（含粘贴讲解词的输入框）');
  assert.ok(/@click="doAutoSubtitle"/.test(subPanel), '字幕面板要有「一键自动字幕」（从声音处理搬来）');
  // 「声音处理」类目已从旧「快捷处理」抽屉拆成左侧图标栏一项（v-else-if="activeTool === '声音处理'"）
  const soundGroup = (editor.match(/v-else-if="activeTool === '声音处理'"[\s\S]*?<\/div>/) || [''])[0];
  assert.ok(soundGroup, '必须能定位「声音处理」类目的按钮组');
});

test('录屏创作·字幕断句标点绝不落句首（用户 2026-07-19：每个分段都要从标点符号结尾断开·标点放句中或句尾·绝不放句首·与人声时刻对齐）', async () => {
  // 同一铁律只留一处（stripLeadPunct），断行/断句/批量分段全过它；与引擎 studio._strip_lead_punct 镜像同规则（预览与导出一致）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const LEAD = '，。！？；、：,.!?;:%）)]」』”’…—·~～';
  const noLead = (lines: string[], what: string) => {
    for (const ln of lines) {
      assert.ok(ln.trim().length > 0, `${what}：绝不出空段 ${JSON.stringify(lines)}`);
      assert.ok(LEAD.indexOf(ln.trim()[0]) < 0, `${what}：段首出现标点 ${JSON.stringify(ln)}`);
    }
  };

  // ① stripLeadPunct：段首标点并回上一段段尾（本段正文仍自成一段）；全文句首标点剥掉；纯标点段不单独成段
  assert.deepStrictEqual(T.stripLeadPunct(['大家好，', ',欢迎', '，来到', '今天。']), ['大家好，,', '欢迎，', '来到', '今天。'], '段首标点并回上一段段尾·文字一字不丢');
  assert.deepStrictEqual(T.stripLeadPunct(['，大家好。']), ['大家好。'], '全文以标点开头→剥掉句首标点');
  assert.deepStrictEqual(T.stripLeadPunct(['你好', '，', '世界']), ['你好，', '世界'], '纯标点段并入上一段·不单独成段');

  // ② splitTextToLines（预览与导出共用）：长句带标点断开后，任何一行都不以标点开头
  const lines = T.splitTextToLines('大家好欢迎来到今天的分享，我们一起来看看这个产品怎么用，首先打开主页。', 12);
  assert.ok(lines.length > 1, '长句确实被断开');
  noLead(lines, '断行');
  assert.ok(lines.join('').includes('分享，'), '逗号应收尾在某一行尾而不是开头');

  // ③ 批量断句 splitScriptIntoSegments：长句在逗号类停顿处断开（攒够 12 字）·每段从标点收尾·绝不以标点开头
  const segs = T.splitScriptIntoSegments('大家好欢迎来到今天的产品分享时间，我们一起来看一下这个功能到底应该怎么用，首先打开主页面。');
  assert.ok(segs.length >= 2, '长讲解词在停顿标点处断开·不再一坨一整段');
  noLead(segs, '批量断句');
  for (const s of segs.slice(0, -1)) assert.ok('。！？!?；;…，,、：'.indexOf(s[s.length - 1]) >= 0, `除末段外每段都要从标点收尾：${JSON.stringify(s)}`);
  // 短碎句不为断而断：没攒够 12 字不在逗号处硬断
  assert.deepStrictEqual(T.splitScriptIntoSegments('你好，世界。'), ['你好，世界。'], '短句不碎断');
  // 句首带标点的脏文本也能兜底（绝不产出以标点开头的段）
  noLead(T.splitScriptIntoSegments('，大家好。，欢迎！'), '脏文本断句');

  // ④ 批量分段 splitScriptIntoCues：时间仍按字数占比铺满总时长、逐句首尾相接（与人声对齐·不留缝不重叠）
  const cues = T.splitScriptIntoCues('大家好欢迎来到今天的产品分享时间，我们一起来看一下这个功能怎么用，首先打开主页面。', 20);
  assert.ok(cues.length >= 2, '长讲解词分成多段字幕');
  noLead(cues.map((c) => c.text), '批量分段');
  assert.strictEqual(cues[0].start, 0, '首段从 0 开始');
  assert.strictEqual(cues[cues.length - 1].end, 20, '末段结尾钉在总时长（对齐·无浮点漂移）');
  for (let i = 1; i < cues.length; i++) assert.ok(Math.abs(cues[i].start - cues[i - 1].end) < 1e-9, '逐句首尾相接·无缝无叠（对齐人声）');
  for (const c of cues) assert.ok(c.end > c.start, '每段时长>0·绝不倒挂');
});

// —— 录屏创作·一键「自动剪掉停顿」进度流式回传（用户 2026-07-14「继续优化录屏创作」）——
//   病根：引擎 studio-autocut 早就逐段吐进度（读取视频信息→分析画面静止段→分析静音段→剪掉 N 段·拼接成片），
//   但后端 runEngineStudio 只把「最后一条」status 留到 close 才随结果一起返回，前端整段 ffmpeg 期间只能干瞪着一句
//   写死的「自动剪辑中…」——长录像剪起来越久、越像卡死。改法：后端把 status 事件实时转发（onStatus 回调）、
//   /autocut 在 spawn 之后切成 NDJSON 边剪边推，前端逐行读、把当前阶段实时上屏。
//   本闸钉死两处命根：① 纯读流函数真跑（跨块断开拼得回·末行无换行不吞·坏行不炸整条流）——边剪边报的地基；
//   ② 四处接线不许被静默改回（后端实时转发 status·/autocut 走 NDJSON 且空体仍先 400·前端读流带 onStatus·面板显阶段）。
test('录屏创作·自动剪辑进度流式回传：纯读流真跑（跨块/末行/坏行）+ 四处接线在位（边剪边报·绝不再干瞪「剪辑中…」）', async () => {
  // ① 纯读流大脑 readNdjsonStream（前端 utils/ndjson.ts·零 DOM·tsx 直接执行）——边剪边报进度的地基
  const { readNdjsonStream } = await import('../../frontend/src/utils/ndjson.js');
  const enc = new TextEncoder();
  const streamFromChunks = (chunks: string[]): ReadableStream<Uint8Array> => {
    let i = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(enc.encode(chunks[i++]));
        else controller.close();
      },
    });
  };

  // ①a 进度行被网络按任意边界切开，也要按序拼回；status 逐条到、result 收尾带成片 data（实时上屏的命根）
  {
    const evs: Array<Record<string, unknown>> = [];
    await readNdjsonStream(
      streamFromChunks([
        '{"type":"status","text":"读取视频信息…"}\n{"type":"sta', // 第二行被从中间切断
        'tus","text":"分析画面静止段…"}\n{"type":"status","text":"分析静音段…"}\n',
        '{"type":"result","data":{"cut":true,"url":"/api/media/x.mp4"}}\n{"type":"done"}\n',
      ]),
      (ev) => evs.push(ev),
    );
    const statuses = evs.filter((e) => e.type === 'status').map((e) => e.text);
    assert.deepStrictEqual(
      statuses,
      ['读取视频信息…', '分析画面静止段…', '分析静音段…'],
      '进度必须逐条按序到（跨块断开也要拼得回，绝不丢中间那条）',
    );
    const result = evs.find((e) => e.type === 'result') as { data?: { cut?: boolean; url?: string } } | undefined;
    assert.ok(result?.data?.cut === true && result?.data?.url === '/api/media/x.mp4', 'result 行要带成片 data（cut/url）');
  }

  // ①b 末行没有换行结尾也要吐出（tail flush）——否则「没有可剪停顿」的 cut:false 收尾会被整段吞掉
  {
    const evs: Array<Record<string, unknown>> = [];
    await readNdjsonStream(streamFromChunks(['{"type":"result","data":{"cut":false}}']), (ev) => evs.push(ev));
    assert.equal(evs.length, 1, '无换行结尾的末行也要解析');
    assert.equal((evs[0] as { data?: { cut?: boolean } }).data?.cut, false, '末行 cut:false 必须收到（绝不吞收尾）');
  }

  // ①c 夹杂非 JSON 噪声行（网关碎片/空行）绝不炸、跳过继续读后面的正经事件
  {
    const evs: Array<Record<string, unknown>> = [];
    await readNdjsonStream(streamFromChunks(['\n乱码噪声行\n{"type":"status","text":"分析静音段…"}\n']), (ev) => evs.push(ev));
    assert.deepStrictEqual(evs.map((e) => e.text), ['分析静音段…'], '坏行只跳过、正经事件照收（绝不整条流报错）');
  }

  // ② 四处接线源码门禁——防有人把「边剪边报」静默改回「干瞪剪辑中…」
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(
    /ev\.type === 'status'[\s\S]{0,160}onStatus/.test(engineRunSrc),
    'runEngineStudio 必须在 status 事件里实时回调 onStatus（而非只把最后一条留到 close）',
  );

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n'); // 2026-08-25 前言归一 studio/upload——NDJSON 头在 upload.ts·合并读
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/autocut 必须以 NDJSON（application/x-ndjson）边剪边推进度');
  assert.ok(/onStatus/.test(routesSrc), '/autocut 必须把 onStatus 接进 runEngineStudio 实时转发进度');
  assert.ok(
    /bytes === 0[\s\S]{0,120}\.status\(400\)/.test(routesSrc),
    '空录像体仍必须在 spawn/流式之前先如实 400（守住 e2e-studio ⑨ 诚实边界）',
  );

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioAutocut 必须用 readNdjsonStream 逐行读进度流');
  assert.ok(/onStatus/.test(studioApiSrc), 'studioAutocut 必须暴露 onStatus 回调把阶段透给面板');
  // 面板侧「自动剪掉停顿」按钮已随 Option A 彻底退役、迁进剪辑器（StudioEditor 复用同一条 studioAutocut 管道）——
  //   结果页不再挂 runAutocut/autocutStage，故此处不再断言面板 wiring；引擎边剪边报 onStatus 的门禁在上面几条继续守。
});

test('录屏创作·录制中「暂停/继续」：计时只算真正在录的时长，暂停的空档绝不计入（与成片时长一致）', async () => {
  // 录制暂停/继续的计时地基（前端 utils/rectimer.ts·纯函数·零 DOM）：MediaRecorder.pause() 停止收帧，
  //   成片时长＝各「在录段」之和、不含暂停空档；显示时长必须与之分毫一致，绝不按墙钟一路狂涨骗人。
  const { resetTimer, startSpan, pauseSpan, elapsedMs } = await import('../../frontend/src/utils/rectimer.js');

  // 1000ms 起录 → 4000ms：真录 3 秒
  let st = startSpan(resetTimer(), 1000);
  assert.equal(elapsedMs(st, 4000), 3000, '开录后按墙钟正常走表');
  // 4000ms 暂停：此后墙钟照走，但计时冻结在 3s
  st = pauseSpan(st, 4000);
  assert.equal(elapsedMs(st, 4000), 3000, '刚暂停：定格 3s');
  assert.equal(elapsedMs(st, 9000), 3000, '暂停 5 秒的空档绝不计入（仍是 3s，不是 8s）');
  // 9000ms 继续 → 11000ms：再录 2 秒，累计 5s（中间暂停的 5s 不算）
  st = startSpan(st, 9000);
  assert.equal(elapsedMs(st, 11000), 5000, '继续后接着累加（3s+2s=5s）');
  // 11000ms 停止（用暂停收口）：定格 5s，与成片时长一致
  st = pauseSpan(st, 11000);
  assert.equal(elapsedMs(st, 999999), 5000, '停止后定格在真正录到的 5s');

  // 防呆：重复暂停幂等、已在录时重复开录不重置起点、墙钟倒流不出负
  assert.deepStrictEqual(pauseSpan(pauseSpan(st, 12000), 13000), st, '已暂停再暂停：原样不动（幂等）');
  const st2 = startSpan(startSpan(resetTimer(), 2000), 5000);
  assert.equal(st2.spanStart, 2000, '已经在走时重复开录不重置起点（不重复起段）');
  assert.equal(elapsedMs(startSpan(resetTimer(), 5000), 1000), 0, '墙钟倒流也绝不给负数');

  // 源码门禁：面板真的接了原生 MediaRecorder pause/resume + 暂停态 + 走 rectimer 累加，防把「暂停」做成只停表的假货
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/mediaRec\.pause\s*\(\s*\)/.test(panelSrc), '录制暂停必须调用原生 MediaRecorder.pause()（真暂停·不是只停表）');
  assert.ok(/mediaRec\.resume\s*\(\s*\)/.test(panelSrc), '录制继续必须调用原生 MediaRecorder.resume()');
  assert.ok(/recPaused/.test(panelSrc), '面板必须有 recPaused 暂停态（驱动按钮切换与红点停闪）');
  assert.ok(/pauseSpan|rectimer/.test(panelSrc), '计时必须走 rectimer 纯函数按「真正在录」累加（暂停不计入）');
});

test('录屏创作·开录前「3-2-1 倒数」：默认开·倒数走完才真开录（给用户切到要录的画面的缓冲）', () => {
  // 为什么要倒数：点「开始录制」后要先切到目标窗口/画面，没缓冲就会把「切窗口」这几秒也录进片头。
  //   倒数现为恒定行为·永远开（用户 2026-07-14：默认就做、不必勾选）；关键铁律＝倒数走完(await runCountdown)之后才 mediaRec.start()，否则等于没缓冲、白倒数。
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!/recCountdown/.test(panelSrc), '倒数已非可勾选项（recCountdown 彻底删除）·改为恒定行为');
  assert.ok(/await\s+runCountdown\(\s*3\s*\)/.test(panelSrc), '开录前无条件 3 秒倒数（默认就做）');
  assert.ok(/countdownN/.test(panelSrc), '面板必须有 countdownN 当前倒数数字（驱动满屏大数字 3→2→1）');
  assert.ok(/cancelCountdown/.test(panelSrc), '倒数期间必须能取消（cancelCountdown·切走/关窗/点取消都不至于卡死）');
  assert.ok(/runCountdown/.test(panelSrc), '必须有 runCountdown 异步倒数（返回是否走完·被取消则不开录）');

  // 顺序铁律：先 await runCountdown、倒数走完才 mediaRec.start()，绝不「先开录再倒数」把切窗口录进去
  const iCd = panelSrc.indexOf('await runCountdown');
  const iStart = panelSrc.indexOf('mediaRec.start(');
  assert.ok(iCd > 0, 'startRecord 必须 await runCountdown（真的等倒数走完）');
  assert.ok(iStart > iCd, 'mediaRec.start() 必须在 await runCountdown 之后（倒数走完才真开录）');

  // 真机卡死根因防回潮：倒数的全部意义就是让用户切到「要录的窗口」，可这一切走本标签就沉入后台，
  //   浏览器会把定时器节流/合并甚至整个冻住（开摄像头画中画走 rAF 的合成路后台直接停）。旧写法「countdownN -= 1 每 tick 减一」
  //   一旦后台丢拍就卡在半路（真机卡死在「1」永不开录）。铁律＝倒数必须按「截止时间戳」现算剩余、且有独立到点兜底与切前台兜底，
  //   任何人改回「每 tick 无脑减一」当场红灯。
  const iRun = panelSrc.indexOf('function runCountdown');
  const iRunEnd = panelSrc.indexOf('\n}', iRun);
  const runBody = panelSrc.slice(iRun, iRunEnd > iRun ? iRunEnd : iRun + 1200);
  assert.ok(/const\s+deadline\s*=\s*Date\.now\(\)\s*\+\s*sec\s*\*\s*1000/.test(runBody), 'runCountdown 必须按「截止时间戳 deadline」倒数（现算剩余秒），绝不按「每 tick 减一」——后台丢拍就卡死');
  assert.ok(/countdownState\(\s*deadline\s*,\s*Date\.now\(\)\s*\)/.test(runBody), 'runCountdown 每次 tick 必须委托纯核 countdownState(deadline, Date.now()) 现算剩余（漏跳几拍也能到点结算·由 countdown.ts 决定性门禁）');
  assert.ok(!/countdownN\.value\s*-=/.test(panelSrc), '绝不允许「countdownN -= 1」这种按 tick 次数减一的脆弱写法（真机卡死在「1」的根因）');
  assert.ok(/countdownDeadlineTimer\s*=\s*setTimeout\(/.test(panelSrc), '必须有独立单发 setTimeout 到点兜底结算（可视 interval 被后台节流/合并也照样开录）');
  assert.ok(/addEventListener\(\s*['"]visibilitychange['"]/.test(panelSrc), '必须挂 visibilitychange 切前台兜底（后台把定时器整个冻住时，一切回前台立刻现算结算，绝不永久卡死）');
  // finishCountdown 收口必须把三个句柄全清掉（interval + 到点兜底 + 切前台监听），绝不留悬挂
  const iFin = panelSrc.indexOf('function finishCountdown');
  const iFinEnd = panelSrc.indexOf('\n}', iFin);
  const finBody = panelSrc.slice(iFin, iFinEnd > iFin ? iFinEnd : iFin + 800);
  assert.ok(/clearInterval\(countdownTimer\)/.test(finBody), 'finishCountdown 必须清可视 interval');
  assert.ok(/clearTimeout\(countdownDeadlineTimer\)/.test(finBody), 'finishCountdown 必须清到点兜底 setTimeout');
  assert.ok(/removeEventListener\(\s*['"]visibilitychange['"]/.test(finBody), 'finishCountdown 必须摘掉 visibilitychange 监听（干净收口不泄漏）');
});

test('录屏创作·倒数纯核 countdownState：按截止时间戳现算·延迟/冻结的一拍触发即收尾（真机卡死在「1」的根因门禁）', async () => {
  // 真机卡死根因＝旧写法「每 tick 减一」，用户切到要录的窗口时本标签沉后台、定时器被节流/合并/冻结→丢拍就卡在半路永不开录。
  //   根治＝倒数只认「到截止时间戳还剩多少」，每次醒来现算：哪怕这一拍被延迟到远超截止时刻才触发，一触发即 done、绝不绕回半路。
  //   这里用 mock 时钟决定性验证纯核（无 DOM、无定时器）——正是无头浏览器复现不了的「冻结的一拍」在这里被钉死。
  const { countdownState } = await import('../../frontend/src/utils/countdown.js');
  const start = 1_000_000;         // 任意起点
  const deadline = start + 3000;   // sec=3
  // 正常逐拍：显示 3→2→1、到点 done（0 只留给已到点，绝不多显示一个「0」再跳走）
  assert.deepStrictEqual(countdownState(deadline, start), { done: false, n: 3 }, '刚开始显示 3');
  assert.deepStrictEqual(countdownState(deadline, start + 999), { done: false, n: 3 }, '第 1 秒内仍显示 3');
  assert.deepStrictEqual(countdownState(deadline, start + 1000), { done: false, n: 2 }, '过 1 秒显示 2');
  assert.deepStrictEqual(countdownState(deadline, start + 2000), { done: false, n: 1 }, '过 2 秒显示 1');
  assert.deepStrictEqual(countdownState(deadline, start + 2500), { done: false, n: 1 }, '2.5 秒仍显示 1（不早跳 0）');
  assert.deepStrictEqual(countdownState(deadline, start + 3000), { done: true, n: 0 }, '到点即 done（真开录）');
  // ★核心：某一拍被后台冻结、延迟到远超截止时刻（甚至几十秒后）才触发——一触发即 done，绝不再绕回半路卡住
  assert.deepStrictEqual(countdownState(deadline, start + 5000), { done: true, n: 0 }, '延迟到 5 秒才触发→照样 done 开录（防卡死）');
  assert.deepStrictEqual(countdownState(deadline, start + 60000), { done: true, n: 0 }, '被冻结整整一分钟才醒→仍 done 开录，绝不永久卡在「1」');
  // 边界：deadline 恰好等于 now、以及 now 略早于 deadline
  assert.strictEqual(countdownState(deadline, deadline).done, true, 'now == deadline 即 done');
  assert.strictEqual(countdownState(deadline, deadline - 1).done, false, 'now 差 1ms 未到点，还没 done');
});

// —— 录屏创作·录制码率按分辨率显式化，根治「录出来很卡」（用户 2026-07-14 真机：刚测试录制的视频很卡）——
//   病根＝MediaRecorder 不显式给 videoBitsPerSecond 时，浏览器默认往往只有 ~2.5Mbps：满屏 30fps 一有动作
//   （滚动/拖窗/放视频）就被硬压成一团，码控还会因扛不住高速画面而丢帧发卡。根治＝按「录制分辨率×帧率」估一个
//   够清晰的目标码率显式喂进 MediaRecorder（并夹在合理上下限：不糊、也不至于软编码器扛不住/文件爆炸），音频也给足。
//   纯函数 recVideoBitsPerSecond 决定性可测——正是无头浏览器复现不了的「录制流畅度」在这里被钉死。
test('录屏创作·录制码率按分辨率显式化：recVideoBitsPerSecond 单调/夹上下限/缺分辨率兜底 1080p30 + StudioPanel 真把 videoBitsPerSecond/audioBitsPerSecond 喂进 MediaRecorder（根治「很卡」）', async () => {
  const { recVideoBitsPerSecond } = await import('../../frontend/src/utils/recbitrate.js');

  // 1080p30：落在合理清晰区间（约 6~9 Mbps·远高于 ~2.5Mbps 的浏览器默认）
  const b1080 = recVideoBitsPerSecond(1920, 1080, 30);
  assert.ok(b1080 >= 6_000_000 && b1080 <= 9_000_000, `1080p30 码率应在 6~9Mbps（实际 ${b1080}）`);

  // 单调：分辨率越高越给足（1440p > 1080p）
  const b1440 = recVideoBitsPerSecond(2560, 1440, 30);
  assert.ok(b1440 > b1080, '1440p 码率必须高于 1080p（越清晰越给足）');

  // 下限：小窗口也不至于糊——夹到 4Mbps 保底
  assert.strictEqual(recVideoBitsPerSecond(640, 480, 30), 4_000_000, '480p 也不低于 4Mbps 保底（再小也别糊）');
  assert.ok(recVideoBitsPerSecond(1280, 720, 30) >= 4_000_000, '720p 不低于 4Mbps 保底');

  // 上限：4K/8K 高帧也封顶 40Mbps（软件编码器扛得住·文件不失控）
  assert.strictEqual(recVideoBitsPerSecond(7680, 4320, 60), 40_000_000, '8K60 封顶 40Mbps');
  assert.ok(recVideoBitsPerSecond(3840, 2160, 60) <= 40_000_000, '4K60 不超过 40Mbps 封顶');

  // 缺分辨率/非法值：兜底按 1080p30，绝不返回 0/NaN 把 MediaRecorder 逼回默认低码率
  assert.strictEqual(recVideoBitsPerSecond(0, 0, 0), b1080, '缺分辨率兜底＝1080p30');
  assert.strictEqual(recVideoBitsPerSecond(NaN, NaN, NaN), b1080, 'NaN 兜底＝1080p30');
  assert.ok(recVideoBitsPerSecond(-1, -1, -1) >= 4_000_000, '负值兜底仍是有限正码率（≥4Mbps 保底）');

  // 源码接线闸：StudioPanel.vue 真把估出的码率喂进 MediaRecorder（视频+音频都显式给·不吃浏览器默认低码率）
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/recVideoBitsPerSecond/.test(panelSrc), 'StudioPanel 必须用 recVideoBitsPerSecond 估算录制码率');
  assert.ok(/videoBitsPerSecond\s*:/.test(panelSrc), 'MediaRecorder 选项必须显式带 videoBitsPerSecond（不吃浏览器默认低码率）');
  assert.ok(/audioBitsPerSecond\s*:/.test(panelSrc), 'MediaRecorder 选项必须显式带 audioBitsPerSecond（音频也给足）');

  // 编码器优先级闸（用户真机两桩病根·无头浏览器复现不了、只能靠源码钉死）：
  //   录制格式必须**首选标准 WebM/VP8+Opus**，绝不首选 VP9、也绝不首选 H.264。
  //   ① 绝不首选 VP9：VP9 软件实时编码极吃 CPU，录 1440p/4K 高分屏 @30 编码器跟不上就**边录边丢帧**→源一卡，
  //      剪辑器预览与导出跟着都卡（「录制出来的视频很卡」病根）。
  //   ② 绝不首选 H.264：浏览器 MediaRecorder 的 H.264 会落到 H.264-in-WebM / Opus-in-MP4 这类**非标准封装**——
  //      ffmpeg（导出）宽容能解、但浏览器 <video>（预览）解不出其音轨→**预览没声音、导出却有声音**（「预览听不到声音」病根）。
  //   ③ VP8+Opus-in-WebM 是浏览器原生标准：预览能解出声、且 VP8 是实时软编专用轻量编码器（WebRTC 同款）不掉帧——一箭双雕。
  //   谁把 VP9 或 H.264 提回「首选」，本闸当场变红。
  const pi = panelSrc.indexOf('function pickRecMime');
  const pickFn = pi >= 0 ? panelSrc.slice(pi, pi + 900) : '';
  assert.ok(pickFn.length > 0, '必须能定位 pickRecMime 函数体');
  const iVp8 = pickFn.indexOf('vp8');
  const iVp9 = pickFn.indexOf('vp9');
  const iH264 = pickFn.search(/codecs=h264|avc1/);
  const firstCodec = pickFn.search(/codecs=/); // 候选表里第一个带 codecs= 的写法＝真正的「首选」编码
  assert.ok(iVp8 >= 0, 'pickRecMime 候选必须含标准 VP8（预览能解出声·实时软编又轻）');
  assert.ok(firstCodec >= 0 && pickFn.slice(firstCodec, firstCodec + 20).includes('vp8'),
    '★首选录制格式必须是标准 VP8+Opus（预览有声 + 实时不掉帧）——第一个 codecs= 候选必须是 vp8');
  if (iVp9 >= 0) assert.ok(iVp8 < iVp9, '★绝不首选 VP9（高分屏录制掉帧发卡·「很卡」病根）——VP8 必须排在 VP9 之前');
  if (iH264 >= 0) assert.ok(iVp8 < iH264, '★绝不首选 H.264（浏览器落到非标准封装·预览没声音病根）——VP8 必须排在任何 H.264 之前');
});

test('录屏创作·录制清晰度按分辨率显式化：屏幕按物理原生分辨率采集(高分屏不再压糊·4K 封顶等比缩)、摄像头显式请求 1080p(不吃 480p 默认) + StudioPanel 真把约束喂进 getDisplayMedia/getUserMedia（根治「录制不清晰」·用户 2026-07-17）', async () => {
  // 用户 2026-07-17：「屏幕/摄像头录制清晰度不够、帧数够了、和分辨率有关吗」——是。清晰度＝分辨率×码率（码率上一条已显式化）。
  //   这一条把**采集分辨率**也显式化：屏幕按物理原生像素请求（高分屏默认按逻辑像素采集会发糊）、摄像头请求 1080p（默认 640×480 发糊）。
  //   两个纯函数决定性可测——正是无头浏览器复现不了的「录制清晰度」在这里被钉死。改前必红：recbitrate.ts 尚无这两个函数时本条必红。
  const { screenCaptureIdeal, cameraCaptureConstraints } = await import('../../frontend/src/utils/recbitrate.js');

  // —— ① screenCaptureIdeal：逻辑分辨率 × 设备像素比 = 物理原生分辨率（ideal ≥ 原生→浏览器给足原生·绝不下采样发糊）——
  assert.deepStrictEqual(screenCaptureIdeal(1920, 1080, 1), { width: { ideal: 1920 }, height: { ideal: 1080 } }, '普通 1080p 屏(dpr1)→请求 1920×1080 原生');
  // 高分屏关键场景：1080p 逻辑 × dpr2 = 3840×2160 物理→按物理 4K 采集（默认只按逻辑 1080p 采集就是发糊的病根）
  assert.deepStrictEqual(screenCaptureIdeal(1920, 1080, 2), { width: { ideal: 3840 }, height: { ideal: 2160 } }, 'HiDPI(dpr2)→按物理 4K 采集（不再压成逻辑 1080p 发糊）');
  assert.deepStrictEqual(screenCaptureIdeal(2560, 1440, 1), { width: { ideal: 2560 }, height: { ideal: 1440 } }, '1440p 屏→请求 2560×1440 原生');
  // 4K 宽封顶等比缩：5K(5120×2880)→3840×2160（超高分辨率码率吃不消·固定码率摊上去反而更糊·封顶更实）
  assert.deepStrictEqual(screenCaptureIdeal(5120, 2880, 1), { width: { ideal: 3840 }, height: { ideal: 2160 } }, '5K→封顶到 4K 等比缩（16:9 保持·不把码率拉爆）');
  assert.deepStrictEqual(screenCaptureIdeal(2560, 1440, 2), { width: { ideal: 3840 }, height: { ideal: 2160 } }, '1440p×dpr2=5120×2880→封顶到 4K 等比缩');
  // 4K 以内的超宽屏不封顶（3440×1440 原样给·不误伤）
  assert.deepStrictEqual(screenCaptureIdeal(3440, 1440, 1), { width: { ideal: 3440 }, height: { ideal: 1440 } }, '4K 宽以内的超宽屏原样请求（不误封顶）');
  // 缺/非法值兜底 1080p（绝不返回 0/NaN 把浏览器逼回默认低分辨率）
  assert.deepStrictEqual(screenCaptureIdeal(0, 0, 0), { width: { ideal: 1920 }, height: { ideal: 1080 } }, '缺分辨率兜底＝1920×1080');
  assert.deepStrictEqual(screenCaptureIdeal(1920, 1080, NaN), { width: { ideal: 1920 }, height: { ideal: 1080 } }, 'dpr 为 NaN→当 1（按逻辑分辨率·不崩）');

  // —— ② cameraCaptureConstraints：摄像头顶格请求设备最高清晰度（用户 2026-07-18「我要这台电脑最高清晰度的录制」）——
  //   ideal 4K＝就近取设备物理上限：720p 摄像头→720p、1080p→1080p、4K→4K，各自吃满、绝不硬撑失败；绝不再人为压到 1080p（好摄像头会被埋没）。
  assert.deepStrictEqual(cameraCaptureConstraints(), { width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 30 } }, '摄像头顶格请求 4K30（ideal 就近取设备最高·摄像头有多高给多高·硬件天花板由设备本身定）');

  // —— ③ 源码接线闸：StudioPanel.vue 真把这两个约束喂进浏览器采集 API（改坏任一环这条先红）——
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/screenCaptureIdeal\(\s*window\.screen/.test(panelSrc), '屏幕采集必须用 screenCaptureIdeal(window.screen…) 按物理原生分辨率请求（高分屏不压糊）');
  assert.ok(/displaySurface:\s*'monitor',\s*\.\.\.capWH/.test(panelSrc), 'getDisplayMedia 的 video 约束必须展开 capWH（把宽高分辨率喂进去·不吃浏览器默认低分辨率）');
  assert.ok(/getUserMedia\(\{\s*video:\s*cameraCaptureConstraints\(\)/.test(panelSrc), '摄像头必须用 cameraCaptureConstraints()（顶格请求设备最高清晰度·不再是 video:true 的 480p 默认）');
  assert.ok(!/getUserMedia\(\{\s*video:\s*true/.test(panelSrc), '绝不能再用 video:true 采摄像头（那是 480p 发糊的病根·必须走 cameraCaptureConstraints）');
});

// ===== 录屏创作·专业时间线编辑器（净室重做·参考桌面两份《视频剪辑功能集成》文档）=====
// 开发文档§4 领域数据模型：项目→轨道→片段→(变换/入出点)。铁律＝领域模型是「单一可信来源」，
//   所有编辑动作都是「纯函数：入参项目、出参新项目」，绝不就地改原对象——唯有如此撤销/重做才能「可回放」。
//   这一批纯核门禁把「分割/移动/裁剪/删除/波纹删除/按时间点取活动片段/时间像素换算/吸附」的语义钉死，
//   是整个编辑器的地基（界面、预览、导出都围绕它协作）。改前必红：timeline.ts 尚不存在时本批必红。

test('录屏创作·时间线领域模型：建项目/加轨/加片段·纯不可变（改动返回新项目·绝不就地改原对象→撤销重做可回放）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  const p0 = T.createProject(1920, 1080);
  assert.deepStrictEqual(p0.canvas, { width: 1920, height: 1080, background: '#000000' }, '建项目＝画布宽高＋默认黑底');
  assert.deepStrictEqual(p0.tracks, [], '新项目零轨道');

  const r1 = T.addTrack(p0, 'video');
  assert.strictEqual(r1.project.tracks.length, 1, '加一条视频轨');
  assert.strictEqual(r1.project.tracks[0].kind, 'video', '轨道类型＝video');
  assert.ok(typeof r1.trackId === 'string' && r1.trackId.length > 0, '返回新轨 id 供后续加片段');
  assert.strictEqual(p0.tracks.length, 0, '★纯不可变：加轨后原项目仍是零轨道（没被就地改）');

  const clip = { id: 'c1', materialId: 'm1', start: 0, duration: 10, inPoint: 0 };
  const p2 = T.addClip(r1.project, r1.trackId, clip);
  assert.strictEqual(p2.tracks[0].clips.length, 1, '片段进轨');
  assert.deepStrictEqual(p2.tracks[0].clips[0], clip, '片段原样入轨（id/素材/起点/时长/入点）');
  assert.strictEqual(r1.project.tracks[0].clips.length, 0, '★纯不可变：加片段后原项目那条轨仍空');

  const f = T.findClip(p2, 'c1');
  assert.ok(f && f.clip.id === 'c1' && f.trackIndex === 0, 'findClip 能按 id 定位片段及其所在轨');
  assert.strictEqual(T.findClip(p2, '不存在'), null, '找不到的 id 返回 null（绝不抛）');
});

test('录屏创作·时间线·分割片段 splitClipAt：播放头处一刀两断·两半共用素材但第二半入点顺移·边界不切', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  const r = T.addTrack(T.createProject(1920, 1080), 'video');
  let p = T.addClip(r.project, r.trackId, { id: 'c1', materialId: 'm1', start: 0, duration: 10, inPoint: 0 });

  const p1 = T.splitClipAt(p, 'c1', 4);
  const cs = p1.tracks[0].clips;
  assert.strictEqual(cs.length, 2, '在片段内部切一刀→变两段');
  assert.deepStrictEqual({ start: cs[0].start, duration: cs[0].duration, inPoint: cs[0].inPoint }, { start: 0, duration: 4, inPoint: 0 }, '前半：起点0·时长4·入点0');
  assert.deepStrictEqual({ start: cs[1].start, duration: cs[1].duration, inPoint: cs[1].inPoint }, { start: 4, duration: 6, inPoint: 4 }, '后半：起点4·时长6·入点顺移到4（接着放·不重播）');
  assert.notStrictEqual(cs[0].id, cs[1].id, '两半 id 不同（各自可选中/操作）');
  assert.strictEqual(p.tracks[0].clips.length, 1, '★纯不可变：分割后原项目仍是一段');

  // 入点非零的片段：切在片内 4 秒处，第二半入点 = 原入点 + 片内偏移
  let q = T.addClip(T.addTrack(T.createProject(1920, 1080), 'video').project, T.addTrack(T.createProject(1920, 1080), 'video').trackId, { id: 'k', materialId: 'm', start: 2, duration: 10, inPoint: 5 });
  const rr = T.addTrack(T.createProject(1920, 1080), 'video');
  q = T.addClip(rr.project, rr.trackId, { id: 'k', materialId: 'm', start: 2, duration: 10, inPoint: 5 });
  const q1 = T.splitClipAt(q, 'k', 6); // 片内偏移 = 6-2 = 4
  assert.deepStrictEqual({ start: q1.tracks[0].clips[0].start, duration: q1.tracks[0].clips[0].duration, inPoint: q1.tracks[0].clips[0].inPoint }, { start: 2, duration: 4, inPoint: 5 }, '入点非零·前半');
  assert.deepStrictEqual({ start: q1.tracks[0].clips[1].start, duration: q1.tracks[0].clips[1].duration, inPoint: q1.tracks[0].clips[1].inPoint }, { start: 6, duration: 6, inPoint: 9 }, '入点非零·后半入点=5+4=9');

  // 边界：切在起点/终点/片外都不切（避免切出零长空段）
  assert.strictEqual(T.splitClipAt(p, 'c1', 0).tracks[0].clips.length, 1, '切在起点→不切');
  assert.strictEqual(T.splitClipAt(p, 'c1', 10).tracks[0].clips.length, 1, '切在终点→不切');
  assert.strictEqual(T.splitClipAt(p, 'c1', 15).tracks[0].clips.length, 1, '切在片外→不切');
  assert.strictEqual(T.splitClipAt(p, '不存在', 4).tracks[0].clips.length, 1, '切不存在的片→原样返回');
});

test('录屏创作·时间线·移动/裁剪 moveClip/trimClipStart/trimClipEnd：拖动改起点·拖边裁入出点·夹紧不越界不倒挂', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  const mk = (clip: any) => { const r = T.addTrack(T.createProject(1920, 1080), 'video'); return T.addClip(r.project, r.trackId, clip); };

  // moveClip：整体平移起点·夹紧 >=0
  let p = mk({ id: 'c', materialId: 'm', start: 4, duration: 6, inPoint: 5 });
  assert.strictEqual(T.moveClip(p, 'c', 12).tracks[0].clips[0].start, 12, '移动到 12');
  assert.strictEqual(T.moveClip(p, 'c', -3).tracks[0].clips[0].start, 0, '移到负数→夹到 0（时间轴没有负时间）');
  assert.strictEqual(T.moveClip(p, 'c', 12).tracks[0].clips[0].duration, 6, '移动只改起点·不改时长/入点');

  // trimClipStart：拖左边到新起点·起点/时长/入点一起变·入点不得<0（不能露出素材开头之前）
  p = mk({ id: 'c', materialId: 'm', start: 2, duration: 10, inPoint: 5 });
  let s = T.trimClipStart(p, 'c', 4).tracks[0].clips[0];
  assert.deepStrictEqual({ start: s.start, duration: s.duration, inPoint: s.inPoint }, { start: 4, duration: 8, inPoint: 7 }, '左边右拖到4：起点4·时长8·入点7（少放前2秒）');
  p = mk({ id: 'c', materialId: 'm', start: 2, duration: 10, inPoint: 1 });
  s = T.trimClipStart(p, 'c', 0).tracks[0].clips[0];
  assert.deepStrictEqual({ start: s.start, duration: s.duration, inPoint: s.inPoint }, { start: 1, duration: 11, inPoint: 0 }, '左边左拖越过素材头→夹到入点0（起点1·最多回到素材开头）');

  // trimClipEnd：拖右边到新终点（绝对时间）·只改时长·不改入点·不得倒挂到起点之前
  p = mk({ id: 'c', materialId: 'm', start: 2, duration: 10, inPoint: 5 });
  let e = T.trimClipEnd(p, 'c', 8).tracks[0].clips[0];
  assert.deepStrictEqual({ start: e.start, duration: e.duration, inPoint: e.inPoint }, { start: 2, duration: 6, inPoint: 5 }, '右边左拖到8：时长6·起点入点不动');
  e = T.trimClipEnd(p, 'c', 1).tracks[0].clips[0];
  assert.ok(e.duration > 0 && e.start === 2, '右边拖到起点之前→夹住·时长恒 >0（绝不倒挂成负时长）');
});

test('录屏创作·时间线·上下拖片段换轨 moveClipToTrack（用户 2026-07-16「视频/音频/画中画/图片都可任意上下拖到别的轨道」）：同类型轨互挪·跨类型拒·同轨退化平移·夹紧·纯不可变', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // 建：视频轨 V1（底轨·含 c1 带画中画框）、视频轨 V2（叠加轨·含 c2）、音频轨 A1（含 a1）
  let base: any = T.createProject(1920, 1080);
  const rv1 = T.addTrack(base, 'video'); base = rv1.project;
  const rv2 = T.addTrack(base, 'video'); base = rv2.project;
  const ra1 = T.addTrack(base, 'audio'); base = ra1.project;
  const V1 = rv1.trackId, V2 = rv2.trackId, A1 = ra1.trackId;
  base = T.addClip(base, V1, { id: 'c1', materialId: 'm1', start: 2, duration: 6, inPoint: 0, box: { x: 0.5, y: 0.5, w: 0.3, h: 0.3 } });
  base = T.addClip(base, V2, { id: 'c2', materialId: 'm2', start: 1, duration: 4, inPoint: 0 });
  base = T.addClip(base, A1, { id: 'a1', materialId: 'ma', start: 0, duration: 8, inPoint: 0 });
  const byId = (p: any, id: string) => p.tracks.find((t: any) => t.id === id);

  // ① 视频→视频（底轨 c1 挪到叠加轨 V2·换轨同时改起点）：原轨摘下、目标轨接上、start＝新值、画中画框原样带过
  const r1 = T.moveClipToTrack(base, 'c1', V2, 5);
  assert.ok(!byId(r1, V1).clips.some((c: any) => c.id === 'c1'), 'c1 已从原视频轨 V1 摘下');
  const c1moved = byId(r1, V2).clips.find((c: any) => c.id === 'c1');
  assert.ok(c1moved, 'c1 已落到目标视频轨 V2');
  assert.strictEqual(c1moved.start, 5, '换轨同时把起点改到 5');
  assert.deepStrictEqual(c1moved.box, { x: 0.5, y: 0.5, w: 0.3, h: 0.3 }, '画中画框原样带过（挪到叠加轨才作小窗·挪回底轨自动满幅·resolveOverlayBox 统一读·此处不特判）');
  assert.strictEqual(byId(r1, V2).clips.length, 2, '目标轨接上后共 2 段（原 c2 + 挪来的 c1）');

  // ② 同轨（目标即原轨）→退化成同轨平移：只改 start·不搬轨不复制
  const r2 = T.moveClipToTrack(base, 'c1', V1, 9);
  assert.strictEqual(byId(r2, V1).clips.length, 1, '同轨仍 1 段（没搬走也没复制成两份）');
  assert.strictEqual(byId(r2, V1).clips[0].start, 9, '同轨退化平移·起点改到 9');

  // ③ 跨类型拒：视频 c1 丢到音频轨 / 音频 a1 丢到视频轨 都原样返回同引用（绝不丢进渲染不了它的轨）
  assert.strictEqual(T.moveClipToTrack(base, 'c1', A1, 3), base, '视频→音频轨：拒·原样返回同引用');
  assert.strictEqual(T.moveClipToTrack(base, 'a1', V1, 3), base, '音频→视频轨：拒·原样返回同引用');

  // ④ 查无片段 / 查无目标轨：原样返回同引用
  assert.strictEqual(T.moveClipToTrack(base, '不存在', V2, 3), base, '查无片段→原样返回');
  assert.strictEqual(T.moveClipToTrack(base, 'c1', '没这轨', 3), base, '查无目标轨→原样返回');

  // ⑤ 换轨落点为负→夹到 0
  const r5 = T.moveClipToTrack(base, 'c2', V1, -4);
  assert.strictEqual(byId(r5, V1).clips.find((c: any) => c.id === 'c2').start, 0, '换轨落点为负→夹到 0（时间轴没有负时间）');

  // ⑥ 纯：原 base 分毫不动（c1 仍在 V1·start 仍 2）
  assert.strictEqual(byId(base, V1).clips.length, 1, '原项目 V1 仍 1 段');
  assert.strictEqual(byId(base, V1).clips[0].id, 'c1', '原项目 c1 仍在 V1');
  assert.strictEqual(byId(base, V1).clips[0].start, 2, '原项目 c1 起点仍 2（换轨是纯函数·绝不 mutate 原对象）');
});

test('录屏创作·时间线·拖到最下方新建一条轨 moveClipToNewTrack（用户 2026-07-16「也可以拖到更下面的轨道」·主流剪辑式往空白处拖出新轨）：末尾建同类空轨·片段挪上去·画中画框带过·各归各·查无不建空轨·夹紧·纯不可变', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // 建：视频轨 V1（底轨·含 c1 带画中画框）、音频轨 A1（含 a1）
  let base: any = T.createProject(1920, 1080);
  const rv1 = T.addTrack(base, 'video'); base = rv1.project;
  const ra1 = T.addTrack(base, 'audio'); base = ra1.project;
  const V1 = rv1.trackId, A1 = ra1.trackId;
  base = T.addClip(base, V1, { id: 'c1', materialId: 'm1', start: 2, duration: 6, inPoint: 0, box: { x: 0.5, y: 0.5, w: 0.3, h: 0.3 } });
  base = T.addClip(base, A1, { id: 'a1', materialId: 'ma', start: 0, duration: 8, inPoint: 0 });
  const byId = (p: any, id: string) => p.tracks.find((t: any) => t.id === id);
  const kinds = (p: any) => p.tracks.map((t: any) => t.kind);

  // ① 视频片段拖到空白处→末尾新建一条**视频**轨（画中画叠加层）·片段从原轨摘下·落到新轨·起点改到新值·画中画框原样带过
  const r1 = T.moveClipToNewTrack(base, 'c1', 5);
  assert.strictEqual(r1.tracks.length, base.tracks.length + 1, '末尾新增了一条轨（总轨数 +1）');
  assert.strictEqual(r1.tracks[r1.tracks.length - 1].kind, 'video', '新建的是**视频**轨（同类·视频→视频）');
  assert.ok(!byId(r1, V1).clips.some((c: any) => c.id === 'c1'), 'c1 已从原视频轨 V1 摘下');
  const c1moved = r1.tracks[r1.tracks.length - 1].clips.find((c: any) => c.id === 'c1');
  assert.ok(c1moved, 'c1 已落到新建的视频轨');
  assert.strictEqual(c1moved.start, 5, '拖到新轨同时把起点改到 5');
  assert.deepStrictEqual(c1moved.box, { x: 0.5, y: 0.5, w: 0.3, h: 0.3 }, '画中画框原样带过（新建的第 2 条视频轨＝叠加层·作小窗）');

  // ② 音频片段拖到空白处→末尾新建一条**音频**轨（各归各·绝不把音频塞进视频新轨）
  const r2 = T.moveClipToNewTrack(base, 'a1', 3);
  assert.strictEqual(r2.tracks[r2.tracks.length - 1].kind, 'audio', '音频片段→新建的是**音频**轨');
  assert.ok(r2.tracks[r2.tracks.length - 1].clips.some((c: any) => c.id === 'a1'), 'a1 落到新音频轨');
  assert.ok(!byId(r2, A1).clips.some((c: any) => c.id === 'a1'), 'a1 已从原音频轨摘下');

  // ③ 落点为负→夹到 0
  const r3 = T.moveClipToNewTrack(base, 'c1', -7);
  assert.strictEqual(r3.tracks[r3.tracks.length - 1].clips.find((c) => c.id === 'c1')?.start, 0, '拖到新轨落点为负→夹到 0');

  // ④ 查无片段：原样返回同引用、**绝不平白建一条空轨**（避免误触多出空轨）
  const r4 = T.moveClipToNewTrack(base, '不存在', 3);
  assert.strictEqual(r4, base, '查无片段→原样返回同引用');
  assert.deepStrictEqual(kinds(r4), kinds(base), '查无片段→轨道构成分毫不变（没平白建空轨）');

  // ⑤ 纯：原 base 分毫不动（c1 仍在 V1·start 仍 2·仍 2 条轨）
  assert.strictEqual(base.tracks.length, 2, '原项目仍 2 条轨（拖到新轨是纯函数·绝不 mutate 原对象）');
  assert.strictEqual(byId(base, V1).clips[0].start, 2, '原项目 c1 起点仍 2');
});

test('录屏创作·时间线·任意上下拖 + 导入落轨 剪辑器接线（用户 2026-07-16「片段可上下拖到别的轨/更下面新建轨·导入素材按落点上到对应轨不再只落第一轨」）：读源码断言·改前必红', async () => {
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // —— DOM 命中：按指针纵向落在哪条泳道（换轨拖拽与素材落轨共用这一处）——
  assert.ok(/function\s+laneAtClientY\s*\([\s\S]{0,320}getBoundingClientRect\(\)[\s\S]{0,220}data-track-id/.test(ed), 'laneAtClientY 必须遍历各轨 DOM 按 clientY 命中泳道、读回 data-track-id/data-kind（换轨与落轨同一处命中·单一可信来源）');
  assert.ok(/function\s+isPointerBelowTracks\s*\([\s\S]{0,260}getBoundingClientRect\(\)\.bottom/.test(ed), 'isPointerBelowTracks 必须判指针是否已在最后一条轨下边缘之下（主流剪辑式往空白处拖出新轨的落区）');
  assert.ok(/function\s+dropTrackIdAt\s*\([\s\S]{0,120}laneAtClientY\(/.test(ed), '换轨命中 dropTrackIdAt 必须复用 laneAtClientY（不另造一套命中逻辑）');
  assert.ok(/function\s+materialDropTrackId\s*\([\s\S]{0,140}laneAtClientY\(/.test(ed), '素材落轨命中 materialDropTrackId 必须复用 laneAtClientY');
  // —— 换轨拖拽：拖过程只预览、拖到空白亮「新建轨」落区，松手才真新建（免边界抖动）——
  assert.ok(/function\s+onDragMove\s*\([\s\S]{0,400}dragToNewTrack\.value\s*=\s*!tgt\s*&&\s*isPointerBelowTracks\(/.test(ed), 'onDragMove 拖到所有轨之下时点亮 dragToNewTrack（据 isPointerBelowTracks 判）');
  assert.ok(/const\s+toNewTrack\s*=\s*d\.kind\s*===\s*'move'\s*&&\s*!dropTrack\s*&&\s*isPointerBelowTracks\(/.test(ed), 'onDragEnd 必须据「move + 没落在已有轨 + 指针在轨下方」判定 toNewTrack');
  assert.ok(/else\s+if\s*\(toNewTrack\)\s*commitFrom\([\s\S]{0,80}moveClipToNewTrack\(d\.base,\s*d\.clipId,\s*target\)/.test(ed), 'onDragEnd 落定分支：拖到空白处→moveClipToNewTrack 新建一条同类轨（走 commitFrom·可撤销）');
  assert.ok(/\bmoveClipToNewTrack\b/.test(ed) && /from ['"][^'"]*utils\/timeline['"]/.test(ed), 'moveClipToNewTrack 必须从 timeline 纯核引入（同一逻辑只留一处·不在剪辑器另造）');
  // —— 导入素材按落点上到对应轨（不再只落第一轨）——
  assert.ok(/function\s+appendMaterialToTimeline\s*\(\s*materialId[^)]*,\s*targetTrackId\??:\s*string/.test(ed), 'appendMaterialToTimeline 必须能收「落到哪条轨」的可选目标轨参数（不再一律接第一条同类轨）');
  assert.ok(/function\s+onTrackDrop\s*\([\s\S]{0,320}materialDropTrackId\(e\.clientY[\s\S]{0,160}appendMaterialToTimeline\(id,\s*tid\s*\|\|\s*undefined\)/.test(ed), 'onTrackDrop 必须按指针落点命中同类轨（materialDropTrackId）再接到那条轨（没命中→undefined＝接第一条同类轨）');
  assert.ok(/function\s+onTrackDragOver\s*\([\s\S]{0,320}dragOverTrackId\.value\s*=\s*mk\s*\?\s*materialDropTrackId\(/.test(ed), 'onTrackDragOver 必须高亮指针此刻压着的那条同类轨（落点预览）');
  // —— 落区高亮的 DOM 钩子（换轨命中要靠它们读回轨 id/类型）——
  assert.ok(/:data-kind="track\.kind"/.test(ed) && /:data-track-id="track\.id"/.test(ed), '每条泳道必须带 data-kind/data-track-id（laneAtClientY 据此命中并判同类）');
  assert.ok(/'is-drop-over':\s*dragOverTrackId\s*===\s*track\.id/.test(ed), '正拖上去的目标轨要高亮（is-drop-over）');
  assert.ok(/v-if="dragToNewTrack"/.test(ed) && /se-newtrack-hint/.test(ed), '拖到空白处时要亮「松手＝新建一条轨道」的落区提示（se-newtrack-hint）');
});

test('录屏创作·时间线·复制一份 duplicateClip（用户 2026-07-16「右键也能编辑这段素材」·主流剪辑式右键复制）：同轨接末端·防 id 撞车·深拷 effects/box/style·查无原样返回·纯不可变', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  let base: any = T.createProject(1920, 1080);
  const rv = T.addTrack(base, 'video'); base = rv.project;
  const V1 = rv.trackId;
  base = T.addClip(base, V1, { id: 'c1', materialId: 'm1', start: 2, duration: 6, inPoint: 1, box: { x: 0.5, y: 0.5, w: 0.3, h: 0.3 }, effects: [{ type: 'speed', params: { rate: 2 } }, { type: 'mute' }] });
  const track = (p: any) => p.tracks.find((t: any) => t.id === V1);

  // ① 复制一份：同轨接在原段末端之后（start ＝ 原 start 2 + 原 duration 6 ＝ 8）、拿新 id、入点/时长/效果/画中画框全带过
  const r1 = T.duplicateClip(base, 'c1');
  assert.strictEqual(track(r1.project).clips.length, 2, '同轨接上一份·共 2 段');
  assert.notStrictEqual(r1.clipId, 'c1', '新副本拿的是新 id、不与原段撞');
  assert.strictEqual(r1.clipId, 'c1-copy', '首份副本 id ＝ 原id-copy');
  const copy = track(r1.project).clips.find((c: any) => c.id === r1.clipId);
  assert.ok(copy, '副本已接进同一条轨');
  assert.strictEqual(copy.start, 8, '副本紧接原段末端（2+6=8）');
  assert.strictEqual(copy.duration, 6, '时长原样带过');
  assert.strictEqual(copy.inPoint, 1, '素材入点原样带过');
  assert.deepStrictEqual(copy.box, { x: 0.5, y: 0.5, w: 0.3, h: 0.3 }, '画中画框原样带过');
  assert.deepStrictEqual(copy.effects, [{ type: 'speed', params: { rate: 2 } }, { type: 'mute' }], '效果链原样带过');

  // ② 深拷：改副本的效果参数 / 画中画框，绝不连累原段（不共享引用）
  copy.box.x = 0.9;
  copy.effects[0].params.rate = 4;
  const orig1 = track(r1.project).clips.find((c: any) => c.id === 'c1');
  assert.strictEqual(orig1.box.x, 0.5, '改副本画中画框·原段纹丝不动（box 深拷）');
  assert.strictEqual(orig1.effects[0].params.rate, 2, '改副本变速倍率·原段纹丝不动（effects 深拷）');

  // ③ 连点复制不撞 id：在已含 c1 + c1-copy 的工程上再复制 c1 → 顺延成 c1-copy2
  const r2 = T.duplicateClip(r1.project, 'c1');
  assert.strictEqual(r2.clipId, 'c1-copy2', '再复制一份·id 顺延成 -copy2（绝不与已有的 c1-copy 撞）');
  assert.strictEqual(track(r2.project).clips.length, 3, '又接上一份·共 3 段');

  // ④ 查无片段：原样返回同引用、clipId 空串（绝不抛）
  const r3 = T.duplicateClip(base, '不存在');
  assert.strictEqual(r3.project, base, '查无片段→原 project 原样返回同引用');
  assert.strictEqual(r3.clipId, '', '查无片段→clipId 空串');

  // ⑤ 纯：原 base 分毫不动（仍 1 段·c1 起点仍 2）
  assert.strictEqual(track(base).clips.length, 1, '原项目仍 1 段（复制是纯函数·绝不 mutate 原对象）');
  assert.strictEqual(track(base).clips[0].start, 2, '原项目 c1 起点仍 2');
});

test('录屏创作·时间线·画中画判定 isOverlayClip（用户 2026-07-16「选中素材右侧出编辑页」·只有叠加层片段才谈位置/大小）：首条视频轨=底轨→非·第2+条视频轨=叠加层→是·音频/字幕轨→非·查无→false·与导出合成划分同口径', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  let base: any = T.createProject(1920, 1080);
  const v1 = T.addTrack(base, 'video'); base = v1.project;   // 第一条视频轨＝底轨
  const v2 = T.addTrack(base, 'video'); base = v2.project;   // 第二条视频轨＝叠加层（画中画）
  const v3 = T.addTrack(base, 'video'); base = v3.project;   // 第三条视频轨＝叠加层
  const a1 = T.addTrack(base, 'audio'); base = a1.project;
  const t1 = T.addTrack(base, 'text'); base = t1.project;
  base = T.addClip(base, v1.trackId, { id: 'base1', materialId: 'm', start: 0, duration: 4, inPoint: 0 });
  base = T.addClip(base, v2.trackId, { id: 'pip1', materialId: 'm', start: 0, duration: 4, inPoint: 0, box: { x: 0.6, y: 0.05, w: 0.3, h: 0.3 } });
  base = T.addClip(base, v3.trackId, { id: 'pip2', materialId: 'm', start: 0, duration: 4, inPoint: 0 });
  base = T.addClip(base, a1.trackId, { id: 'aud1', materialId: 'm', start: 0, duration: 4, inPoint: 0 });
  base = T.addClip(base, t1.trackId, { id: 'txt1', materialId: 'm', start: 0, duration: 4, inPoint: 0, text: '字' });

  assert.strictEqual(T.isOverlayClip(base, 'base1'), false, '底轨（第一条视频轨）片段＝铺满画布·非画中画（不摆位置/大小控件）');
  assert.strictEqual(T.isOverlayClip(base, 'pip1'), true, '第二条视频轨片段＝叠加层·是画中画');
  assert.strictEqual(T.isOverlayClip(base, 'pip2'), true, '第三条视频轨片段＝叠加层·是画中画');
  assert.strictEqual(T.isOverlayClip(base, 'aud1'), false, '音频轨片段＝非画中画');
  assert.strictEqual(T.isOverlayClip(base, 'txt1'), false, '字幕轨片段＝非画中画');
  assert.strictEqual(T.isOverlayClip(base, '不存在'), false, '查无片段→false（绝不抛）');

  // 与导出的叠加划分同口径：合成计划里的叠加层数＝被判为画中画的片段数（pip1/pip2 各 1 段·共 2 层）——面板/导出绝不各判各的
  const plan = T.timelineExportPlanComposite(base);
  assert.strictEqual(plan.overlays.length, 2, '导出合成计划里叠加层＝2（pip1/pip2）·与 isOverlayClip 判定同一套底轨/叠加划分');
});

test('录屏创作·时间线·智能海报衬底 setCanvasPoster/clearCanvasPoster/posterCoverZonesHint（草稿参数「智能海报」铺在画布最底层·纯不可变·可撤销）：设/清幂等不改原项目·布局提示如实说画中画落在哪几个角', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  let base: any = T.createProject(1920, 1080);
  const v1 = T.addTrack(base, 'video'); base = v1.project;
  const v2 = T.addTrack(base, 'video'); base = v2.project;   // 画中画（右上角）
  base = T.addClip(base, v1.trackId, { id: 'base1', materialId: 'm', start: 0, duration: 4, inPoint: 0 });
  base = T.addClip(base, v2.trackId, { id: 'pip1', materialId: 'm', start: 0, duration: 4, inPoint: 0, box: { x: 0.64, y: 0.05, w: 0.32, h: 0.32 } });

  // setCanvasPoster：纯不可变——原项目 canvas 一字不动，新项目才带 poster
  const withP = T.setCanvasPoster(base, '/api/studio/media/poster-1.jpg');
  assert.strictEqual(withP.canvas.poster, '/api/studio/media/poster-1.jpg', 'setCanvasPoster 写进 canvas.poster');
  assert.ok(base.canvas.poster === undefined, '原项目不被改（纯不可变·撑撤销/重做）');
  assert.strictEqual(withP.canvas.width, base.canvas.width, '只换 poster·宽高纹丝不动');
  assert.strictEqual(withP.tracks, base.tracks, '轨道原样带过（同引用·只换 canvas）');

  // 传空串/非串＝当清除（等同 clearCanvasPoster）
  assert.ok(T.setCanvasPoster(withP, '').canvas.poster === undefined, '设空串＝清除海报');
  assert.ok(T.setCanvasPoster(withP, null as never).canvas.poster === undefined, '设非串＝清除海报（不崩）');

  // clearCanvasPoster：抹掉字段·幂等（本就没海报也原样返回新项目·不抛）
  const cleared = T.clearCanvasPoster(withP);
  assert.ok(!('poster' in cleared.canvas), 'clearCanvasPoster 把 poster 键彻底抹掉（回黑底留白）');
  assert.ok(!('poster' in T.clearCanvasPoster(base).canvas), 'clearCanvasPoster 幂等·本就没海报也不崩');

  // posterCoverZonesHint：把画中画落在哪几个角如实说给生图模型（让那处也留简洁）；无画中画→空串
  const hint = T.posterCoverZonesHint(base);
  assert.ok(hint.includes('右上角'), '画中画落右上角→提示词点名「右上角」让海报那处留简洁');
  const bareHint = T.posterCoverZonesHint(T.createProject(1920, 1080));
  assert.strictEqual(bareHint, '', '没有画中画→空串（不给多余提示·保持提示词干净）');
});

// —— 录屏创作·「录着就别拆」保活接线（用户 2026-07-16「一旦开录，关录屏页面 / 强刷浏览器都继续录，除非回录屏页面按暂停 / 停止」）——
//    根因：浏览器那台屏幕录制器（MediaRecorder）活在 StudioPanel 组件的作用域里，组件一卸载 onBeforeUnmount 就把它停了。
//    原本 `v-if="showStudio"`——用户一关录屏页面，面板即卸载、录制被迫中断。这正是要根治的。
//    修法（单一可信来源 + 录着就保活）：
//      · recsession.ts 两枚模块级单例信号——studioRecordingActive（是否在录）+ studioOpen（面板开合）（进程内单例·跨组件挂载/卸载持续存在）；
//      · StudioPanel 把「是否在录（含已暂停）」镜射进 studioRecordingActive（录制状态唯一翻转点），组件真被拆时清掉它绝不留僵尸浮标；
//      · 宿主挂载条件＝想看或正在录（mounted＝studioOpen || studioRecordingActive）——录着即便关掉也只是 v-show 隐藏、组件留 DOM 里继续录；
//      · 收起页面但还在录→顶部亮「● 录制中·点此返回」浮标，一点即回去暂停/停止；
//      · 后台录制自停→sync 抢在渲染前把 studioOpen 顶起来，杜绝「两者都假」一瞬卸载丢成片。
//    ★宿主位置（用户 2026-07-18「管理员录屏时代登到其他用户，录制不暂停」）：这套保活接线连同录屏面板本体，已从首页 ChatHome
//      提到 App 顶层的 GlobalStudioLayer（挂在 <router-view> 之外）——这样代登切身份把路由子树整棵重挂时，宿主纹丝不动、录制器不被销毁。
//      首页只留一枚共用的开合开关（studioOpen·起别名 showStudio）作打开入口。
//    这条把整条接线钉死：日后谁把宿主改回 `v-if="studioOpen"`、或删了保活信号/浮标/自动亮回、或把宿主移回路由子树内，跑一次 npm test 立刻红——
//    避免「关个页面录制就没了」的用户那个诉求悄悄回退。（只读前端 .vue/.ts 源码比对·不碰运行中产品·零行为改）
test('录屏创作·关页面/离开也继续录：保活信号 studioRecordingActive 全链接线钉死（宿主已提到 App 级 GlobalStudioLayer·关面板只隐藏不卸载·浮标返回·后台自停自动亮回）', () => {
  const rec = fs.readFileSync(new URL('../../frontend/src/utils/recsession.ts', import.meta.url), 'utf8');
  const panel = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8');
  const layer = fs.readFileSync(new URL('../../frontend/src/components/GlobalStudioLayer.vue', import.meta.url), 'utf8');
  const home = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8');

  // ① 单一可信来源：两枚模块级单例信号（进程内单例·跨组件挂载/卸载持续存在）——录制态 + 面板开合
  assert.match(
    rec,
    /export\s+const\s+studioRecordingActive\s*=\s*ref\(false\)/,
    'recsession.ts 应导出模块级单例 `studioRecordingActive = ref(false)`——这枚跨组件长存的信号是「录着就别拆」的地基，改名/移走则全链失联',
  );
  assert.match(
    rec,
    /export\s+const\s+studioOpen\s*=\s*ref\(false\)/,
    'recsession.ts 应导出模块级单例 `studioOpen = ref(false)`——宿主提到 App 级后，它跟首页里的打开入口 / Esc 收起共用这一枚开合开关，改名/移走则入口与面板失联',
  );

  // ② StudioPanel：把「是否在录（含已暂停）」镜射进信号（录制状态唯一翻转点）；组件真被拆时清掉它，绝不留僵尸浮标
  assert.ok(
    panel.includes("import { studioRecordingActive } from '../utils/recsession'"),
    'StudioPanel.vue 应引入 studioRecordingActive——面板是录制状态的源头，不接它就没法把「在录」告诉宿主',
  );
  assert.ok(
    /studioRecordingActive\.value\s*=\s*rec\b/.test(panel),
    'StudioPanel.vue 必须在 recording 变化处把状态镜射进信号（studioRecordingActive.value = rec）——这是「录着」的唯一翻转点，丢了宿主永远以为没在录、照旧一关就拆',
  );
  assert.ok(
    /onBeforeUnmount\([\s\S]*?studioRecordingActive\.value\s*=\s*false/.test(panel),
    'StudioPanel.vue 的 onBeforeUnmount 里必须把信号清成 false——组件真被拆掉（如退出登录整页卸载）时绝不留一枚「录制中」的僵尸浮标',
  );

  // ③ GlobalStudioLayer（App 级宿主·路由树之外）：挂载条件＝想看或正在录——录着即便关掉也只 v-show 隐藏、组件留 DOM 继续录
  assert.ok(
    /import\s*\{[^}]*\bstudioRecordingActive\b[^}]*\}\s*from\s*'\.\.\/utils\/recsession'/.test(layer) &&
      /import\s*\{[^}]*\bstudioOpen\b[^}]*\}\s*from\s*'\.\.\/utils\/recsession'/.test(layer),
    'GlobalStudioLayer.vue 应从 recsession 引入 studioOpen 与 studioRecordingActive——宿主据它们决定「录着就把面板保活着别卸载」',
  );
  assert.match(
    layer,
    /const\s+mounted\s*=\s*computed\(\(\)\s*=>\s*studioOpen\.value\s*\|\|\s*studioRecordingActive\.value\)/,
    'GlobalStudioLayer.vue 挂载条件必须是 `mounted = studioOpen || studioRecordingActive`——少了后半段，正在录时一关页面 mounted 就变假、面板被卸载、录制中断（用户诉求回退）',
  );
  assert.match(
    layer,
    /v-if="mounted"\s+v-show="studioOpen"><StudioPanel/,
    '录屏面板宿主必须是 `v-if="mounted" v-show="studioOpen"`——v-if 决定「录着就不拆」、v-show 决定「关了只隐藏」；谁改回 `v-if="studioOpen"`，关页面即卸载即停录',
  );

  // ④ 收起页面但还在录 → 顶部「录制中·点此返回」浮标，一点即回去暂停/停止
  assert.ok(
    layer.includes('class="rec-return-chip"') &&
      /v-if="studioRecordingActive\s*&&\s*!studioOpen"/.test(layer) &&
      /@click="openStudio"/.test(layer),
    'GlobalStudioLayer 必须有「录制中·点此返回」浮标（class="rec-return-chip"·仅在录着且页面收起时显示·点击回到录屏页面）——否则用户后台录着却找不到入口去暂停/停止',
  );

  // ⑤ 后台录制自停 → sync 抢在渲染前把面板亮回来，杜绝「两者都假」一瞬卸载丢成片
  assert.match(
    layer,
    /watch\(\s*studioRecordingActive,[\s\S]*?studioOpen\.value\s*=\s*true;[\s\S]*?flush:\s*'sync'\s*\}/,
    'GlobalStudioLayer.vue 必须有一枚 `flush: "sync"` 的 watch(studioRecordingActive)：后台录制自停时抢在渲染前把 studioOpen 亮回来，杜绝「studioOpen/active 一瞬都假」导致面板被卸载、刚录那段成片丢失',
  );

  // ⑥ 首页仍是打开录屏页面的入口：ChatHome 借共用的 studioOpen（起别名 showStudio）开合，绝不各记各的
  assert.ok(
    /import\s*\{[^}]*\bstudioOpen\s+as\s+showStudio\b[^}]*\}\s*from\s*'\.\.\/utils\/recsession'/.test(home),
    'ChatHome.vue 应从 recsession 引入 `studioOpen as showStudio`——首页只借这枚共用开关开 / 收录屏页面，面板本体已在 App 级宿主里，故代登重挂首页时录制不受影响（同处可一并引入 studioRecordingActive 供切角色收尾判「录着没」，不影响本断言）',
  );
});

// —— 录屏创作·「管理员录屏时代登到其他用户，录制不暂停」（用户 2026-07-18）——
//    根因：代登（管理员免密切到某普通用户身份）过去靠 location.reload() 整页刷新来把各身份分区数据按新身份重载；
//    而整页刷新会把浏览器那场屏幕采集（getDisplayMedia）连同网页文档一起销毁——正录着屏的管理员一代登，录制就断了。
//    修法（保留网页文档、只重挂路由子树）：
//      · 录屏面板宿主提到 App 顶层的 GlobalStudioLayer，挂在 <router-view> 之外——重挂路由树时它纹丝不动，MediaRecorder 不被销毁；
//      · auth.ts 加一枚「身份纪元」identityEpoch + bumpIdentityEpoch()，App 用它作 <router-view> 的 :key；
//      · 代登进（UserManager.doImpersonate）/ 出（ImpersonationBanner.doExit）改为「切令牌 + 复位身份 + 自增纪元」——
//        key 一变整棵路由子树按新身份干净重挂（各分区数据重载、绝不串台），效果等同过去的整页刷新，但不销毁文档、录制不断。
//    这条把整条接线钉死：谁把宿主移回路由子树内、或把代登改回 location.reload()、或删了 identityEpoch 的 key，
//    跑一次 npm test 立刻红——避免「管理员录屏一代登就断」重新出现。（只读前端源码比对·不碰运行中产品）
test('录屏创作·管理员代登不中断录制：面板宿主提到路由树外 + 代登靠身份纪元重挂路由（非整页刷新）全链钉死', () => {
  const appVue = fs.readFileSync(new URL('../../frontend/src/App.vue', import.meta.url), 'utf8');
  const authTs = fs.readFileSync(new URL('../../frontend/src/stores/auth.ts', import.meta.url), 'utf8');
  const userMgr = fs.readFileSync(new URL('../../frontend/src/components/UserManager.vue', import.meta.url), 'utf8');

  // ① App.vue：路由子树按身份纪元 keyed（代登切身份即重挂），录屏宿主 GlobalStudioLayer 挂在 <router-view> 之外（重挂不波及）
  assert.ok(
    /<router-view[^>]*:key="authStore\.identityEpoch"/.test(appVue),
    'App.vue 的 <router-view> 必须 `:key="authStore.identityEpoch"`——代登自增纪元即让整棵路由子树按新身份干净重挂（代替整页刷新）',
  );
  assert.ok(
    /import\s+GlobalStudioLayer\s+from\s+'\.\/components\/GlobalStudioLayer\.vue'/.test(appVue) &&
      /<GlobalStudioLayer\s*\/>/.test(appVue),
    'App.vue 必须挂 <GlobalStudioLayer />（录屏面板宿主）——它在 <router-view> 之外，代登重挂路由树时纹丝不动，录制器不被销毁',
  );
  // 宿主必须是 <router-view> 的同级兄弟（在其之外），绝不能被 keyed 的路由子树包住——否则重挂会连它一起拆掉、录制中断
  assert.ok(
    appVue.indexOf('<GlobalStudioLayer') > appVue.indexOf('<router-view') &&
      !/<router-view[\s\S]*<GlobalStudioLayer[\s\S]*<\/router-view>/.test(appVue),
    'GlobalStudioLayer 必须是 <router-view> 的同级兄弟（在其之外）——若被 keyed 的路由子树包住，代登重挂会把它一并卸载、录制中断',
  );

  // ② auth.ts：身份纪元状态 + 自增动作（keyed 重挂的驱动）
  assert.match(
    authTs,
    /identityEpoch:\s*0/,
    'auth.ts state 必须有 `identityEpoch: 0`——它是 <router-view> 的 key，切身份即自增触发按新身份重挂',
  );
  assert.match(
    authTs,
    /bumpIdentityEpoch\(\)\s*\{[\s\S]*?this\.identityEpoch\+\+/,
    'auth.ts 必须有 `bumpIdentityEpoch()` 自增 identityEpoch——代登进 / 出用它代替整页刷新',
  );

  // 三个入口必须调用同一切换函数，先切令牌再重挂，切换过程不得整页刷新。
  const switcher = fs.readFileSync(new URL('../../frontend/src/utils/switchUser.ts', import.meta.url), 'utf8');
  const accountPage = fs.readFileSync(new URL('../../frontend/src/components/chat/AccountPanel.vue', import.meta.url), 'utf8');
  const home2 = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8');
  for (const caller of [userMgr, home2, accountPage]) {
    assert.match(caller, /await switchUser\(auth, router, /);
    assert.doesNotMatch(caller, /auth\.beginImpersonation\(/);
  }
  assert.ok(
    /auth\.beginImpersonation\([\s\S]*?auth\.bumpIdentityEpoch\(\)/.test(switcher),
    'UserManager.vue 进入代登必须 `beginImpersonation(...) → bumpIdentityEpoch()`——靠重挂路由树按目标身份重载数据',
  );
  assert.ok(
    !/location\.reload\(/.test(userMgr + accountPage + switcher),
    'UserManager.vue 绝不能再有 location.reload()——整页刷新会销毁正在进行的屏幕录制，代登进即断录（用户 2026-07-18）',
  );

  // ④ 代登出（2026-08-30 横幅退役·真源挪到 utils/impersonation.ts）：切回管理员令牌 → 重新拉 /me 复位身份 → 自增纪元重挂（正常路径不整页刷新）
  const impUtil = fs.readFileSync(new URL('../../frontend/src/utils/impersonation.ts', import.meta.url), 'utf8');
  assert.ok(
    /auth\.endImpersonation\(\)/.test(impUtil) &&
      /apiGet<[^>]*>\('\/api\/auth\/me'\)/.test(impUtil) &&
      /auth\.applyMe\(/.test(impUtil) &&
      /auth\.bumpIdentityEpoch\(\)/.test(impUtil),
    'utils/impersonation.ts 退出代登必须 `endImpersonation() → 拉 /api/auth/me → applyMe → bumpIdentityEpoch()`——不整页刷新地复位管理员身份并重挂，录制不断',
  );
  // 工作区菜单和账号页均标明代登状态，两个出口都走原有退出流程。
  const menu = fs.readFileSync(new URL('../../frontend/src/components/chat/WorkspaceMenu.vue', import.meta.url), 'utf8');
  const dock = fs.readFileSync(new URL('../../frontend/src/components/chat/WorkbenchDock.vue', import.meta.url), 'utf8');
  assert.match(menu, /auth\.isImpersonating \? \(uiText\('代登 ·'\) \+ ' '\) \+ auth\.user\?\.username/);
  assert.match(menu, /choose\('exit-impersonation'\)[\s\S]*退出代登/);
  assert.match(accountPage, /auth\.isImpersonating \? '普通用户 · 代登中'/);
  assert.match(accountPage, /emit\('exit'\)">返回管理员账号/);
  assert.doesNotMatch(dock, /<AccountPanel|account-trigger/, '工作台不应重复挂载账号入口');
  assert.match(menu, /class="account-trigger"[^>]*choose\('account'\)/);
  assert.match(home2, /<AccountPanel[^>]*@exit="[^"]*onMenuSelect\('exit-impersonation'\)/);
  assert.match(home2, /key === 'exit-impersonation'[\s\S]*?onExitImpersonation\(\)/);
  assert.match(home2, /await exitImpersonationFully\(auth\)/);
  assert.ok(
    !/ImpersonationBanner/.test(fs.readFileSync(new URL('../../frontend/src/App.vue', import.meta.url), 'utf8')),
    'App.vue 不再挂 ImpersonationBanner（橙色横幅已退役）',
  );

  // ⑤ 身份卫生：录屏宿主在路由树外、代登切身份时它不重挂，故必须自己盯住身份纪元——没在录就把面板收起给一块干净地，
  //    否则这块唯一不随身份重挂的区域会把上一个身份的「我的录像」等私有数据留在眼前串台（隐私底线极高）。只有正在录才留着继续录。
  const layer = fs.readFileSync(new URL('../../frontend/src/components/GlobalStudioLayer.vue', import.meta.url), 'utf8');
  assert.match(
    layer,
    /watch\(\s*\(\)\s*=>\s*auth\.identityEpoch,[\s\S]*?if\s*\(\s*!studioRecordingActive\.value\s*\)\s*studioOpen\.value\s*=\s*false/,
    'GlobalStudioLayer.vue 必须 watch(auth.identityEpoch)：切身份时若「没在录」就 studioOpen=false 收起面板给一块干净地——面板在路由树外不随身份重挂，不主动收起就会把上个身份的私有录像列表留着串台（正在录才留着继续录）',
  );
});

// 录屏创作·「切换角色」（同一个人换自己的角色·代登的近亲路径）正录着屏时也不中断录制（用户 2026-07-18）。
//    与代登的区别：代登是换成「另一个人」，本地缓存键含用户名天然分区；切角色是「同一个人换角色」用户名不变、
//    缓存键相同，故必须先手清本地对话缓存再重挂，否则上个角色的对话会串进新角色。收尾分两路——正录着走身份纪元
//    重挂（与代登同一条不刷新通道·录制一秒不断）、没录着仍走整页刷新（日常高频动作·不录时最彻底零回归）。
//    这条把「录着才免刷新、且两路都先清缓存」钉死，防有人图省事把它无条件改成免刷新（会放大串数据风险）或把清缓存删了。
test('录屏创作·切换角色时也不中断录制：正录着走身份纪元重挂（免刷新）、没录着仍整页刷新，且两路都先清本地对话缓存防串台', () => {
  const chatHome = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8');
  const m = chatHome.match(/async function onRoleSwitched\(\)[\s\S]*?\n}/);
  assert.ok(m, 'ChatHome.vue 应有 onRoleSwitched()（切换角色的收尾）');
  const body = m![0];
  // ① 先清本地对话缓存（同一个人换角色·缓存键相同，不清就跨角色串数据）——两路收尾之前都要做
  assert.ok(
    /idbSet\(convKey\(\),\s*\[\]\)/.test(body) && /localStorage\.removeItem\(LIVE_KEY\(\)\)/.test(body),
    'onRoleSwitched 必须先清本地对话缓存（idbSet(convKey(),[]) + 移除 LIVE_KEY）——同一个人换角色缓存键相同，不清就把上个角色对话串进新角色',
  );
  // ② 正录着屏 → 身份纪元自增重挂（免整页刷新·录制不断）；没录着 → 仍整页刷新
  assert.ok(
    /if\s*\(\s*studioRecordingActive\.value\s*\)\s*auth\.bumpIdentityEpoch\(\)\s*;?\s*else\s*window\.location\.reload\(\)/.test(body),
    'onRoleSwitched 收尾必须 `if (studioRecordingActive.value) auth.bumpIdentityEpoch(); else window.location.reload()`——正录着走免刷新的身份纪元重挂让录制不断，没录着仍走整页刷新（零回归）',
  );
  // ③ 录屏保活信号必须真被引入（否则上面的判断是空壳）
  assert.ok(
    /import\s*\{[^}]*\bstudioRecordingActive\b[^}]*\}\s*from\s*'\.\.\/utils\/recsession'/.test(chatHome),
    "ChatHome.vue 必须从 '../utils/recsession' 引入 studioRecordingActive——切角色收尾据它判「录着没」决定免刷新还是整页刷新",
  );
});

// 录屏创作·「整页刷新 / 浏览器崩溃后，把刷新前已录的那部分捞回来」（用户 2026-07-16）。
//    诚实边界：整页刷新会把屏幕采集会话连同网页文档一起销毁，任何纯浏览器录屏都无法在刷新后接着采集——
//    这不是「穿越刷新继续录」，能救回的只有「刷新那一刻之前已经边录边落进浏览器本地库的片段」。这是一层「别全丢」的安全网。
//    做法＝录制中 MediaRecorder 每秒切出的每一块，都顺手写进浏览器本地库（recrecovery/IndexedDB）；回到录屏页面时探一下有没有
//    「上次异常没正常收尾遗留」的底稿，有就亮出恢复条，一点把已录部分拼回来送进剪辑器。安全网原则：所有本地库读写层层吞异常，
//    绝不因为捞回这条支线的任何失败而拖累正在进行的真录制。这条把整条接线钉死：谁把「边录边落 / 收尾清底稿 / 进面板探底稿 / 恢复条」
//    任何一环拆了，跑一次 npm test 立刻红——避免这层「刷新/崩溃别全白录」的安全网悄悄回退。（只读前端源码比对·不碰运行中产品·零行为改）
test('录屏创作·刷新/崩溃后捞回已录部分：边录边落本地库→进面板探底稿→恢复条拼回剪辑器 全链接线钉死（安全网·非穿越刷新续录）', () => {
  const recov = fs.readFileSync(new URL('../../frontend/src/utils/recrecovery.ts', import.meta.url), 'utf8');
  const panel = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8');

  // ① 捞回模块导出整套本地库读写 API（安全网的地基）——少一个前端就接不上
  for (const fn of ['beginRecoverySession', 'appendRecoveryChunk', 'loadRecoverySession', 'clearRecoverySessions', 'describeRecoverable']) {
    assert.ok(
      new RegExp(`export\\s+(?:async\\s+)?function\\s+${fn}\\b`).test(recov),
      `recrecovery.ts 应导出 ${fn}——这是「边录边落 / 载回 / 清底稿 / 人话摘要」那套安全网 API，缺一个 StudioPanel 就接不上`,
    );
  }

  // ② StudioPanel 接进这套 API
  assert.ok(
    /import\s*\{[\s\S]*?beginRecoverySession[\s\S]*?appendRecoveryChunk[\s\S]*?clearRecoverySessions[\s\S]*?\}\s*from\s*'\.\.\/utils\/recrecovery'/.test(panel),
    "StudioPanel.vue 应从 '../utils/recrecovery' 引入捞回 API——不接它，录制中就没往本地库落片段，刷新后无从捞起",
  );

  // ③ 开录即开一场捞回会话：两条路径（双轨 / 单轨）都要在 mediaRec.start(1000) 之前 await beginRecovery()
  //    （先把这场元信息落库拿到会话 id，后续每秒片段才有处可续；漏了就落不进片段）
  assert.strictEqual(
    (panel.match(/await\s+beginRecovery\(\)\s*;/g) || []).length,
    2,
    '开录处必须在两条路径（双轨 + 单轨）各 `await beginRecovery()` 一次——漏了哪条，那种录法刷新后就捞不回',
  );
  assert.ok(
    /beginRecoverySession\(\{[\s\S]*?startedAt:\s*Date\.now\(\)/.test(panel),
    'beginRecovery 必须把本场元信息（含 startedAt）落库——恢复条要据它复原剪辑器画布 / 双轨、显示「录制于 HH:MM」',
  );

  // ④ 边录边落：三个 ondataavailable（双轨主屏 / 双轨摄像头 / 单轨）里都要把这一块顺手写进本地库
  assert.ok(
    /if\s*\(recRecoveryId\)\s*void\s+appendRecoveryChunk\(recRecoveryId,\s*'desktop',\s*ev\.data\)/.test(panel),
    '主屏每收到一块（ondataavailable）都要 appendRecoveryChunk(...,"desktop",ev.data) 落本地——这是「边录边落」的主屏侧，漏了主屏那段刷新后全丢',
  );
  assert.ok(
    /if\s*\(recRecoveryId\)\s*void\s+appendRecoveryChunk\(recRecoveryId,\s*'camera',\s*ev\.data\)/.test(panel),
    '双轨摄像头每收到一块也要 appendRecoveryChunk(...,"camera",ev.data) 落本地——漏了捞回时画中画那条第二轨就没了',
  );

  // ⑤ 正常收尾＝抹掉底稿：只有「异常没走到这」的会话才留给下次捞回，避免正常录完还误弹恢复条
  assert.ok(
    /function\s+maybeFinalizeRecording\(\)[\s\S]*?clearRecoverySessions\(\)[\s\S]*?recRecoveryId\s*=\s*null/.test(panel),
    '收尾（maybeFinalizeRecording）里必须 clearRecoverySessions() 并把 recRecoveryId 清空——正常录完就抹掉底稿，否则下次进来又误弹一条恢复',
  );

  // ⑥ 进面板探底稿 + 恢复条一点即拼回剪辑器（走与正常录完相同的进剪辑器 + 存库路径·DRY）
  assert.ok(
    /onMounted\([\s\S]*?checkRecoverable\(\)/.test(panel),
    'onMounted 里必须 checkRecoverable()——进录屏页面就探一下有没有上次遗留、可捞回的底稿，有才谈得上亮恢复条',
  );
  assert.ok(
    /loadRecoverySession\(\)/.test(panel) && /recoverable\.value\s*=/.test(panel),
    'checkRecoverable 必须 loadRecoverySession() 并把结果放进 recoverable——恢复条据它显隐',
  );
  assert.ok(
    panel.includes('class="rec-recover"') &&
      /v-if="recoverable\s*&&\s*!recording\s*&&\s*!editorOpen"/.test(panel) &&
      /@click="acceptRecovery"/.test(panel) &&
      /@click="discardRecovery"/.test(panel),
    '模板必须有恢复条（class="rec-recover"·仅在有底稿且不在录不在剪辑器时显示·「恢复进剪辑器」acceptRecovery / 「丢弃」discardRecovery 两个动作）',
  );
  assert.ok(
    /function\s+acceptRecovery\(\)[\s\S]*?enterEditor\(\)[\s\S]*?autoSaveRecording\(/.test(panel),
    'acceptRecovery 必须复用 enterEditor() + autoSaveRecording()——捞回的这段走与正常录完完全相同的进剪辑器 + 存库路径（DRY·不另起一套）',
  );

  // ⑦ 恢复条文案要如实点破边界：救回的是「已录部分」，刷新之后的画面找不回——绝不把它说成「穿越刷新继续录」
  assert.ok(
    /刷新之后的画面没采集到、无法找回/.test(panel),
    '恢复条必须如实写明「刷新之后的画面没采集到、无法找回」——诚实边界，别让用户误以为能穿越刷新续录',
  );
});

// 录屏创作·捞回模块的两个纯函数助手（不碰本地库·可在 node 直接单测）：扩展名判定 + 「可捞回底稿」说人话。
test('录屏创作·捞回·纯函数 recoveryExtFromMime / describeRecoverable：按封装格式给扩展名·把底稿说成「约 X MB · 录制于 HH:MM」', async () => {
  const R = await import('../../frontend/src/utils/recrecovery.js');

  // 扩展名：只有 mp4 与 webm 两种录制产物
  assert.strictEqual(R.recoveryExtFromMime('video/mp4'), 'mp4', 'mp4 封装→mp4');
  assert.strictEqual(R.recoveryExtFromMime('video/webm;codecs=vp9'), 'webm', 'webm 封装→webm');
  assert.strictEqual(R.recoveryExtFromMime(''), 'webm', '空/未知→兜底 webm');

  // 人话摘要：约 X MB · 录制于 HH:MM（给恢复条一眼认出是哪次录的）
  const desc = R.describeRecoverable(3 * 1048576, new Date(2026, 6, 16, 9, 5).getTime());
  assert.match(desc, /^约 \d+(\.\d)? MB · 录制于 \d\d:\d\d$/, '摘要格式＝约 X MB · 录制于 HH:MM');
  assert.match(desc, /约 3 MB/, '3MB 的底稿摘要显示「约 3 MB」');
  assert.match(desc, /09:05/, '9:05 开录→「录制于 09:05」（时分补零）');
  assert.match(R.describeRecoverable(0, Date.now()), /约 0\.1 MB/, '再小也至少显示「约 0.1 MB」，不显示 0 让人以为没东西');
});

test('录屏创作·时间线·删除/波纹删除 removeClip/rippleDelete + totalDuration：删留空位·波纹删后段左移补位·总时长取最远片段末端', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  const r = T.addTrack(T.createProject(1920, 1080), 'video');
  let p = r.project;
  p = T.addClip(p, r.trackId, { id: 'A', materialId: 'm', start: 0, duration: 4, inPoint: 0 });
  p = T.addClip(p, r.trackId, { id: 'B', materialId: 'm', start: 4, duration: 6, inPoint: 0 });
  p = T.addClip(p, r.trackId, { id: 'C', materialId: 'm', start: 10, duration: 2, inPoint: 0 });
  assert.strictEqual(T.totalDuration(p), 12, '总时长＝最远片段末端 10+2=12');
  assert.strictEqual(T.totalDuration(T.createProject(1920, 1080)), 0, '空项目总时长0');

  // 普通删除：只挖掉 B·留下空位（A/C 位置不动）
  const rm = T.removeClip(p, 'B');
  assert.strictEqual(rm.tracks[0].clips.length, 2, '删掉一段');
  assert.deepStrictEqual(rm.tracks[0].clips.map((c) => c.id), ['A', 'C'], '剩 A、C');
  assert.strictEqual(rm.tracks[0].clips.find((c) => c.id === 'C')?.start, 10, '普通删除不补位：C 仍在 10');

  // 波纹删除：挖掉 B·其后的 C 左移「B 的时长」补位（A 在 B 之前·不动）
  const rp = T.rippleDelete(p, 'B');
  assert.deepStrictEqual(rp.tracks[0].clips.map((c) => c.id), ['A', 'C'], '波纹删后剩 A、C');
  assert.strictEqual(rp.tracks[0].clips.find((c) => c.id === 'A')?.start, 0, '波纹删：A 在被删段之前·纹丝不动');
  assert.strictEqual(rp.tracks[0].clips.find((c) => c.id === 'C')?.start, 4, '波纹删：C 左移 6（10-6=4）补上空位');
  assert.strictEqual(p.tracks[0].clips.length, 3, '★纯不可变：删除后原项目仍3段');
});

test('录屏创作·素材右击删除 removeMaterialClips + addTrack 防重号：连带删掉该素材所有引用片段·空出的叠加轨清掉·底轨恒留·删中间轨后新轨绝不撞号', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // 底轨(track-1)：主录像 A + 把导入素材 V 接在主轨尾 B；叠加轨(track-2)：V 作画中画 C；叠加轨(track-3)：另一素材 W 的 E；音频轨(track-4)：引用主录像的 D。
  let p = T.createProject(1080, 1920);
  const base = T.addTrack(p, 'video'); p = base.project;   // track-1 底轨
  p = T.addClip(p, base.trackId, { id: 'A', materialId: 'rec-0', start: 0, duration: 4, inPoint: 0 });
  p = T.addClip(p, base.trackId, { id: 'B', materialId: 'V', start: 4, duration: 3, inPoint: 0 });
  const ov1 = T.addTrack(p, 'video'); p = ov1.project;     // track-2 叠加（画中画）·全是 V
  p = T.addClip(p, ov1.trackId, { id: 'C', materialId: 'V', start: 1, duration: 2, inPoint: 0 });
  const ov2 = T.addTrack(p, 'video'); p = ov2.project;     // track-3 叠加（另一素材 W）
  p = T.addClip(p, ov2.trackId, { id: 'E', materialId: 'W', start: 0, duration: 5, inPoint: 0 });
  const au = T.addTrack(p, 'audio'); p = au.project;       // track-4 音频（引用主录像·与 V 无关）
  p = T.addClip(p, au.trackId, { id: 'D', materialId: 'rec-0', start: 0, duration: 4, inPoint: 0 });
  assert.strictEqual(p.tracks.length, 4, '构造：底轨+2叠加+音频=4 条轨');

  const out = T.removeMaterialClips(p, 'V');
  const anyV = out.tracks.some((t: any) => t.clips.some((c: any) => c.materialId === 'V'));
  assert.ok(!anyV, '删素材 V：时间线上再无任何片段引用 V（散在底轨的 B 与画中画的 C 都被挖掉）');
  assert.strictEqual(out.tracks[0].id, base.trackId, '底轨仍在（第 0 条恒留·结构不塌）');
  assert.deepStrictEqual(out.tracks[0].clips.map((c: any) => c.id), ['A'], '底轨里 B(引用 V) 被挖掉·只剩 A');
  const ids = out.tracks.map((t: any) => t.id);
  assert.ok(!ids.includes(ov1.trackId), '因删 V 而变空的叠加轨（画中画那条）被清掉·不留空轨');
  assert.ok(ids.includes(ov2.trackId) && ids.includes(au.trackId), '不引用 V 的叠加轨(W)与音频轨原样保留');
  assert.strictEqual(out.tracks.length, 3, '4 条轨去掉 1 条空叠加轨＝3 条');
  assert.strictEqual(p.tracks.length, 4, '★纯不可变：删除后原项目仍 4 条轨');
  assert.ok(p.tracks.some((t: any) => t.clips.some((c: any) => c.materialId === 'V')), '★纯不可变：原项目里 V 的片段仍在');

  // 底轨被删空也恒留（不塌）
  let q = T.createProject(1080, 1920);
  const qb = T.addTrack(q, 'video'); q = qb.project;
  q = T.addClip(q, qb.trackId, { id: 'X', materialId: 'V', start: 0, duration: 3, inPoint: 0 });
  const q2 = T.removeMaterialClips(q, 'V');
  assert.strictEqual(q2.tracks.length, 1, '底轨即使被删空也保留（第 0 条恒留）');
  assert.strictEqual(q2.tracks[0].clips.length, 0, '底轨被删空·clips 为空但轨还在');

  // addTrack 防重号：删掉中间轨后剩 [track-1, track-3, track-4]，再加轨必须是 track-5（按最大编号+1），绝不是「轨数+1」得到的已存在的 track-4
  assert.deepStrictEqual(ids, ['track-1', 'track-3', 'track-4'], '删掉中间那条叠加轨后·余下轨号不连续（1、3、4）');
  const added = T.addTrack(out, 'video');
  assert.strictEqual(added.trackId, 'track-5', '★防重号：新轨号取「现有最大编号+1」＝5（旧「轨数+1」会得已存在的 track-4 撞号）');
  const dup = added.project.tracks.filter((t: any) => t.id === added.trackId).length;
  assert.strictEqual(dup, 1, '新轨号在全工程唯一·绝不与任何现存轨重号');
});

test('录屏创作·素材右击删除·前端接线门禁：素材卡挂 @contextmenu＝openMaterialMenu、录像本体不可删、删素材连带删片段并可撤销（撤销/重做经 stash 把素材条一并请回）', () => {
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 每张素材卡右键→弹「删除素材」（用户 2026-07-17「导入的素材，可以右击删除」）
  assert.ok(/@contextmenu[.\w]*="openMaterialMenu\(/.test(src), '每张素材卡必须挂 @contextmenu＝openMaterialMenu（右击导入/生成的素材弹「删除」）');
  // 「本次录像 / 摄像头」是本工程原始录像·不可删：可删判定收成单一口径 materialDeletable（挡掉 rec-0/rec-cam），菜单显隐与删除护栏都走它
  const canDelFn = (src.match(/function materialDeletable\(id: string\): boolean[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/rec-0/.test(canDelFn) && /rec-cam/.test(canDelFn), 'materialDeletable 必须挡掉本次录像/摄像头（rec-0/rec-cam 不可删·单一口径）');
  const openFn = (src.match(/function openMaterialMenu\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/materialDeletable\(/.test(openFn), 'openMaterialMenu 必须以 materialDeletable 为门（只有导入/生成的素材弹菜单·录像本体不弹·不拦原生右键）');
  const delFn = (src.match(/function deleteMaterial\(id: string\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/rec-0/.test(delFn) && /rec-cam/.test(delFn), 'deleteMaterial 必须再挡一道 rec-0/rec-cam（护栏·绝不误删原始录像）');
  // 卡片提示文字只在「可删」的素材上出现「右击可下载/删除」——绝不对不可删的录像本体谎称可删（诚实提示）
  assert.ok(/materialDeletable\(m\.id\)\s*\?\s*'；右击可下载\/删除'/.test(src), '素材卡的 title 提示必须按 materialDeletable(m.id) 决定是否显「右击可下载/删除」（不可删的录像本体不谎称可删）');
  // 删素材＝连带删掉时间线上引用它的所有片段·走 commit 可撤销找回（主流剪辑式「删素材连带删片段」）
  assert.ok(/commit\s*\(\s*removeMaterialClips\s*\(/.test(delFn), '删素材必须走 commit(removeMaterialClips(...))（连带删每一处引用片段·一步可撤销找回）');
  assert.ok(/\bremoveMaterialClips\b/.test(src), '必须复用 timeline 纯函数 removeMaterialClips（连带删片段+清空叠加轨+底轨恒留，与 addTrack 防重号配套）');
  // addedMaterials 不在历史快照里→撤销/重做后靠 stash + syncStashedMaterials 把「片段找回却素材条没了」的素材请回（否则悬空引用·面板缺条）
  assert.ok(/deletedMaterialsStash/.test(src), '必须有 deletedMaterialsStash 暂存删过的素材（含地址·供撤销时原样请回·addedMaterials 不进历史快照故单独兜）');
  const undoFn = (src.match(/function undo\(\)[\s\S]*?\n\}/) || [''])[0];
  const redoFn = (src.match(/function redo\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/syncStashedMaterials\(\)/.test(undoFn) && /syncStashedMaterials\(\)/.test(redoFn), 'undo/redo 都必须调 syncStashedMaterials（撤销找回片段→素材条回面板·重做删光片段→素材条再移出·始终与时间线一致）');
  // 菜单本体：有 materialMenu 状态、删除项走 deleteMaterialFromMenu、复用 se-clipmenu 整屏遮罩、支持 Esc 且摘监听不泄漏
  assert.ok(/materialMenu/.test(src) && /deleteMaterialFromMenu/.test(src), '必须有 materialMenu 状态与 deleteMaterialFromMenu（菜单里「删除素材」这一项）');
  assert.ok(/se-clipmenu-backdrop[\s\S]{0,300}closeMaterialMenu/.test(src), '素材菜单必须有整屏透明遮罩·点空白即 closeMaterialMenu 关掉（复用 se-clipmenu 那套样式）');
  assert.ok(/function\s+onMaterialMenuKey[\s\S]{0,140}Escape/.test(src) && /removeEventListener\('keydown',\s*onMaterialMenuKey,\s*true\)/.test(src), '素材菜单必须支持 Esc 关闭·且关闭时摘掉键盘监听（捕获段监听摘除必须带 capture 标记·不泄漏）');
});

test('录屏创作·图片素材只作画中画·绝不落主视频轨 materialMustOverlay：静图落主轨会黑屏＋卡住播放时钟（主预览是 <video>）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // 主预览是一个 <video> 元素：它既解不了 PNG/JPG（喂进去整块显黑），又要靠它 timeupdate 驱动播放时钟（静图没时钟→播放头不再走、连播放一起卡死）。
  //   故图片一律只作画中画（叠加轨用 <img> 正确渲染）；视频可作主画面；纯音频落音频轨、不碰视频轨。此判定单一可信来源＝materialMustOverlay。
  assert.strictEqual(T.materialMustOverlay('image'), true, '图片只能作画中画叠加·绝不占主画面（否则黑屏＋卡住播放时钟）');
  assert.strictEqual(T.materialMustOverlay('video'), false, '视频可作主画面（底轨）');
  assert.strictEqual(T.materialMustOverlay('audio'), false, '纯音频落音频轨·与「叠加与否」无关');
});

test('录屏创作·图片不落主轨·前端接线门禁：＋/拖到轨道/画中画对图片一律叠成画中画（走同一处 materialMustOverlay 判定）·没主画面垫底时如实拦不摆黑屏', () => {
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/\bmaterialMustOverlay\b/.test(src), '必须从 timeline 复用纯谓词 materialMustOverlay（图片是否只能作叠加·单一可信来源·绝不各处各写 kind===image）');
  // ＋ 按钮 / 拖到轨道都汇到 appendMaterialToTimeline：它是图片能否触及主轨的唯一隘口——图片必须在此改叠成画中画，绝不落主视频轨。
  const appendFn = (src.match(/function appendMaterialToTimeline\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/materialMustOverlay\(m\.kind\)/.test(appendFn), 'appendMaterialToTimeline 必须以 materialMustOverlay(m.kind) 为门（＋/拖轨的唯一隘口·图片在此就被改道）');
  assert.ok(/materialMustOverlay\(m\.kind\)\)\s*\{\s*appendMaterialAsOverlay\(materialId,\s*targetTrackId\)\s*;\s*return/.test(appendFn), '图片必须改走 appendMaterialAsOverlay 叠成画中画（绝不落主视频轨黑屏·targetTrackId 透传尊重用户落点轨道·用户 2026-07-26）');
  // 画中画入口 appendMaterialAsOverlay：没主画面垫底时·视频可自己先作底轨、图片作不了底轨→如实拦并给回执（就此断开「图片↔叠加」相互转派·绝不成环、绝不黑屏）。
  const overlayFn = (src.match(/function appendMaterialAsOverlay\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/materialMustOverlay\(m\.kind\)/.test(overlayFn), 'appendMaterialAsOverlay 没底轨分支必须用 materialMustOverlay 区分图片/视频（图片拦下·视频转 appendMaterialToTimeline 作底轨）');
  assert.ok(/materialMustOverlay\(m\.kind\)\)\s*\{\s*materialNote\.value\s*=/.test(overlayFn), '图片没主画面垫底时必须设 materialNote 如实告知（先放画面再叠图·绝不静默失败·绝不摆黑屏糊弄）');
  assert.ok(/appendMaterialToTimeline\(materialId\)/.test(overlayFn), '视频没底轨时仍转 appendMaterialToTimeline 自己作底轨（零回归·且此路对图片会被上面的 materialMustOverlay 拦回·不成环）');
  // 回执必须真显到素材面板（否则等于没告知）；＋ 按钮对图片的提示文字要诚实（说「叠成画中画」而非谎称「接主轨末尾」）。
  assert.ok(/v-if="materialNote"/.test(src), 'materialNote 必须真显示在素材面板（放置失败给人话·不让用户以为没反应）');
  assert.ok(/se-material-add[\s\S]{0,220}m\.kind === 'image'/.test(src), '＋ 按钮对图片的提示必须诚实（图片＝叠成画中画·不谎称「接到主视频轨末尾」）');
});

test('录屏创作·时间线·按时间点取活动片段 clipsActiveAt：合成层序自下而上·区间左闭右开', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // 两条轨：track0＝上层(叠在最上·后画)，track1＝下层(打底·先画)。开发文档§5.1：自下而上合成。
  let p = T.createProject(1920, 1080);
  const a = T.addTrack(p, 'video'); p = a.project;      // track0 上层
  const b = T.addTrack(p, 'video'); p = b.project;      // track1 下层
  p = T.addClip(p, a.trackId, { id: 'TOP', materialId: 'm', start: 0, duration: 10, inPoint: 0 });
  p = T.addClip(p, b.trackId, { id: 'BOT', materialId: 'm', start: 0, duration: 10, inPoint: 0 });

  const act = T.clipsActiveAt(p, 5);
  assert.strictEqual(act.length, 2, 't=5 两层都活跃');
  assert.deepStrictEqual(act.map((x: any) => x.clip.id), ['BOT', 'TOP'], '★合成层序：下层(BOT)在前先画、上层(TOP)在后压上——调用方按返回顺序画即可');

  assert.deepStrictEqual(T.clipsActiveAt(p, 0).map((x: any) => x.clip.id), ['BOT', 'TOP'], '起点 t=0 左闭·算活跃');
  assert.strictEqual(T.clipsActiveAt(p, 10).length, 0, '终点 t=10 右开·不算活跃（避免片段末端与下一段起点重叠双画）');
  assert.strictEqual(T.clipsActiveAt(p, 99).length, 0, '超出所有片段→空');
});

test('录屏创作·时间线·预览取帧 sourceTimeAt：给定时间轴时刻→顶层活跃片段该取素材的第几秒（预览真正跟随时间线的地基）', async () => {
  // 预览要「跟随时间线」而非「原片直播」，核心就是这个纯函数：站在时间轴的某一刻 t，
  //   算出「此刻画面上该显示的，是哪个素材的第几秒」。铁律＝素材取帧时间 = 片段入点 + (t − 片段起点)，
  //   即「片段在时间轴上走了多久，就从它的入点往后取多久」——裁过头(inPoint≠0)、平移过(start≠0)都由这条式子统一算对。
  //   顶层优先：多轨叠放时取最上面那条(tracks[0])的活跃片段（和 clipsActiveAt「自下而上·末元素即顶层」一致）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const mk = (clip: Clip) => { const r = T.addTrack(T.createProject(1920, 1080), 'video'); return T.addClip(r.project, r.trackId, clip); };

  // 未裁未移的原片：素材取帧时间＝时间轴时刻本身
  let p = mk({ id: 'c', materialId: 'm', start: 0, duration: 8, inPoint: 0 });
  assert.strictEqual(T.sourceTimeAt(p, 3)?.sourceTime, 3, '原片 t=3→取素材第3秒');
  assert.strictEqual(T.sourceTimeAt(p, 0)?.sourceTime, 0, '起点 t=0 左闭→取素材第0秒');
  assert.strictEqual(T.sourceTimeAt(p, 8), null, '终点 t=8 右开→无活跃片段（返回 null·预览定格黑场/末帧由界面定）');
  assert.strictEqual(T.sourceTimeAt(p, -1), null, '负时刻→null');
  assert.strictEqual(T.sourceTimeAt(p, 3)?.clip.id, 'c', '返回活跃片段本身（界面据 materialId 取对应素材）');

  // 裁过头的片段（trimClipStart 后 start/inPoint 同时变）：取帧时间要沿入点顺延
  p = mk({ id: 'c', materialId: 'm', start: 2, duration: 6, inPoint: 2 });
  assert.strictEqual(T.sourceTimeAt(p, 2)?.sourceTime, 2, '裁头片 t=2(片头)→取素材第2秒(入点)');
  assert.strictEqual(T.sourceTimeAt(p, 5)?.sourceTime, 5, '裁头片 t=5→入点2+(5-2)=5');
  assert.strictEqual(T.sourceTimeAt(p, 0), null, '在片段起点之前→null');
  assert.strictEqual(T.sourceTimeAt(p, 8), null, '在片段末端(2+6=8)右开→null');

  // 平移过的片段（moveClip 只改 start·inPoint 不变）：时间轴时刻减去起点再加入点
  p = mk({ id: 'c', materialId: 'm', start: 5, duration: 8, inPoint: 0 });
  assert.strictEqual(T.sourceTimeAt(p, 5)?.sourceTime, 0, '平移到5的片 t=5(片头)→取素材第0秒(入点)');
  assert.strictEqual(T.sourceTimeAt(p, 6)?.sourceTime, 1, '平移片 t=6→入点0+(6-5)=1');

  // 多轨叠放：取最上面那条(tracks[0])的活跃片段
  let q = T.createProject(1920, 1080);
  const top = T.addTrack(q, 'video'); q = top.project;   // tracks[0] 顶层
  const bot = T.addTrack(q, 'video'); q = bot.project;   // tracks[1] 打底
  q = T.addClip(q, top.trackId, { id: 'TOP', materialId: 'mt', start: 0, duration: 10, inPoint: 100 });
  q = T.addClip(q, bot.trackId, { id: 'BOT', materialId: 'mb', start: 0, duration: 10, inPoint: 0 });
  const hit = T.sourceTimeAt(q, 5);
  assert.ok(hit, '重叠时刻必须命中片段');
  assert.strictEqual(hit.clip.id, 'TOP', '叠放取顶层：t=5 顶层片段胜出（预览显示最上面那层）');
  assert.strictEqual(hit.sourceTime, 105, '顶层取帧时间＝入点100+(5-0)=105');

  // 空项目/空轨：无活跃片段
  assert.strictEqual(T.sourceTimeAt(T.createProject(1920, 1080), 3), null, '空项目→null');
});

test('录屏创作·时间线·预览续放地基 baseVideoFrameAt/nextBaseVideoStartAfter/firstClipStart/tailClockStep：配乐/画中画比主视频长时，预览能一路放到整条真正末尾（不再卡在主视频结尾早停）', async () => {
  // 病根：预览主时钟是底轨 <video>，它一到底轨结尾就没时钟了 → 即便配乐（最典型＝背景音乐比视频长）/画中画还长着，预览也停住；
  //   而导出成片是「所有轨」一起算的、完整到整条末尾 → 预览与成片对不上。这几个纯函数就是「预览也放到整条末尾」的地基，逐条钉死。
  const T = await import('../../frontend/src/utils/timeline.js');

  // 工程 A：底轨主视频 [0,30]，配乐音频轨 [0,60]（背景音乐比视频长 30 秒——最常见的一种）
  let a = T.createProject(1920, 1080);
  const av = T.addTrack(a, 'video'); a = av.project; // tracks[0]＝底轨
  const aa = T.addTrack(a, 'audio'); a = aa.project; // 配乐音频轨
  a = T.addClip(a, av.trackId, { id: 'V', materialId: 'mv', start: 0, duration: 30, inPoint: 0 });
  a = T.addClip(a, aa.trackId, { id: 'M', materialId: 'mm', start: 0, duration: 60, inPoint: 0 });

  // ① 关键不变量：底轨此刻有画面时，baseVideoFrameAt === sourceTimeAt（同片段·同取帧秒）→ 底轨连续到底的绝大多数工程零回归
  const baseFrame = T.baseVideoFrameAt(a, 10);
  const activeFrame = T.sourceTimeAt(a, 10);
  assert.ok(baseFrame && activeFrame, '主视频播放期间两种取帧方式都必须有结果');
  assert.strictEqual(baseFrame.clip.id, activeFrame.clip.id, '底轨有画面时：baseVideoFrameAt 与 sourceTimeAt 命中同一片段（零回归不变量）');
  assert.strictEqual(baseFrame.sourceTime, activeFrame.sourceTime, '底轨有画面时：两者取帧秒一致');
  assert.strictEqual(baseFrame.clip.id, 'V', 't=10 底轨活跃片段＝主视频 V');
  // ② 分水岭：底轨结尾之后（配乐还在响），baseVideoFrameAt 返回 null（底轨 <video> 定格不去显配乐素材），而 sourceTimeAt 会命中配乐
  assert.strictEqual(T.baseVideoFrameAt(a, 45), null, 't=45 底轨已无画面→null（底轨 <video> 绝不去显配乐/无画面素材）');
  assert.strictEqual(T.sourceTimeAt(a, 45)?.clip.id, 'M', '对照：sourceTimeAt 此刻命中配乐（正因如此不能拿它驱动底轨 <video>）');
  assert.strictEqual(T.baseVideoFrameAt(a, 30), null, 't=30 底轨片尾右开→null');

  // ③ 底轨「下一段起点」只认底轨、不误跳配乐
  assert.strictEqual(T.nextBaseVideoStartAfter(a, 30), Infinity, '底轨 30 之后再无底轨片段→Infinity（该交尾段时钟）');
  assert.strictEqual(T.nextBaseVideoStartAfter(a, -1), 0, '底轨最靠前片段起点＝0');
  assert.strictEqual(T.firstClipStart(a), 0, '整条最靠前片段起点＝0（循环回头落点）');
  assert.strictEqual(T.totalDuration(a), 60, '整条总时长＝配乐末端 60（预览要放到这里）');

  // ④ 尾段时钟推进（核心）：主视频结尾后，配乐继续放到整条末尾
  let s = T.tailClockStep(a, 30, 1, false);
  assert.strictEqual(s.action, 'run', '主视频结尾(30)后、离整条末尾还远→run（尾段时钟继续带配乐走）');
  assert.strictEqual(s.playhead, 31, 'run：播放头前进到 30+1=31');
  s = T.tailClockStep(a, 30, 0, false);
  assert.strictEqual(s.playhead, 30, '本段第一帧 dt=0→播放头不跳（30 原地）');
  s = T.tailClockStep(a, 59.5, 1, false);
  assert.strictEqual(s.action, 'stop', '前进后到/超整条末尾(60)且未循环→stop');
  assert.strictEqual(s.playhead, 60, 'stop：播放头停在整条末尾 60');
  s = T.tailClockStep(a, 59.5, 1, true);
  assert.strictEqual(s.action, 'loop', '到末尾且开了循环→loop');
  assert.strictEqual(s.playhead, 0, 'loop：回到整条开头 0 续放');

  // 工程 B：底轨有空档 [0,10]+[20,30]，配乐 [0,30]——尾段时钟前进途中又撞上底轨片段，要「交回底轨」
  let b = T.createProject(1920, 1080);
  const bv = T.addTrack(b, 'video'); b = bv.project;
  const ba = T.addTrack(b, 'audio'); b = ba.project;
  b = T.addClip(b, bv.trackId, { id: 'V1', materialId: 'mv', start: 0, duration: 10, inPoint: 0 });
  b = T.addClip(b, bv.trackId, { id: 'V2', materialId: 'mv', start: 20, duration: 10, inPoint: 0 });
  b = T.addClip(b, ba.trackId, { id: 'M', materialId: 'mm', start: 0, duration: 30, inPoint: 0 });
  assert.strictEqual(T.baseVideoFrameAt(b, 15), null, '底轨空档 t=15→null（该刻只有配乐）');
  assert.strictEqual(T.nextBaseVideoStartAfter(b, 0), 20, '底轨 0 之后的下一段起点＝20（越过空档·不算同起点的 V1）');
  assert.strictEqual(T.nextBaseVideoStartAfter(b, 15), 20, '空档中 15 之后的下一底轨片段起点＝20');
  s = T.tailClockStep(b, 15, 10, false);
  assert.strictEqual(s.action, 'resume', '前进越过底轨下一段起点(20)→resume（交回底轨 <video>）');
  assert.strictEqual(s.playhead, 20, 'resume：播放头精确落到底轨片头 20（不冲过头）');
  s = T.tailClockStep(b, 11, 1, false);
  assert.strictEqual(s.action, 'run', '还在空档里(11→12)、没到下一底轨片头→run');
  assert.strictEqual(s.playhead, 12, 'run：前进到 12');

  // 工程 C：底轨（第一条视频轨）为空、只有画中画（第二条视频轨）——baseVideoFrameAt 只认第一条视频轨
  let c = T.createProject(1920, 1080);
  const c1 = T.addTrack(c, 'video'); c = c1.project; // tracks[0] 底轨（留空）
  const c2 = T.addTrack(c, 'video'); c = c2.project; // 画中画叠加轨
  c = T.addClip(c, c2.trackId, { id: 'OV', materialId: 'mo', start: 0, duration: 10, inPoint: 0 });
  assert.strictEqual(T.baseVideoFrameAt(c, 5), null, '底轨空、只有画中画→null（只认第一条视频轨·画中画由画中画层显）');
  assert.strictEqual(T.nextBaseVideoStartAfter(c, -1), Infinity, '底轨一段都没有→Infinity');

  // 边界：空项目/字幕配音先于主视频起
  assert.strictEqual(T.firstClipStart(T.createProject(1920, 1080)), 0, '空项目 firstClipStart＝0');
  assert.strictEqual(T.nextBaseVideoStartAfter(T.createProject(1920, 1080), 0), Infinity, '无视频轨→Infinity');
});

test('录屏创作·预览续放·剪辑器接线门禁（读源码断言·改前必红）：底轨 <video> 只显底轨画面，配乐/画中画比主视频长时交「尾段时钟」放到整条末尾（不再卡在主视频结尾早停）', () => {
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 三个新纯函数已引入剪辑器（预览续放的地基）
  assert.ok(/\bbaseVideoFrameAt,/.test(ed) && /\bnextBaseVideoStartAfter,/.test(ed) && /\btailClockStep,/.test(ed), '必须 import baseVideoFrameAt/nextBaseVideoStartAfter/tailClockStep');
  assert.ok(/const tailActive = ref\(false\)/.test(ed), '必须有尾段时钟开关 tailActive');

  // ② 底轨 <video> 的素材地址只认底轨（baseVideoFrameAt）——绝不再拿 sourceTimeAt 把配乐/画中画素材塞进底轨 <video>
  const pmu = (ed.match(/const previewMaterialUrl = computed\(\(\) => \{[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(pmu, '必须能取到 previewMaterialUrl computed 体');
  assert.ok(/baseVideoFrameAt\(/.test(pmu), 'previewMaterialUrl 只按底轨取帧（baseVideoFrameAt）');
  assert.ok(!/sourceTimeAt\(/.test(pmu), 'previewMaterialUrl 不得再用 sourceTimeAt（否则底轨 <video> 会去显配乐/无画面素材）');

  // ③ onTimeUpdate：底轨驱动 + 尾段接管期间让位 + 底轨放完转交尾段时钟（不再直接 v.pause 停住＝早停根因）
  const otu = (ed.match(/function onTimeUpdate\(e: Event\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(otu, '必须能取到 onTimeUpdate 函数体');
  assert.ok(/baseVideoFrameAt\(/.test(otu), 'onTimeUpdate 按底轨画面驱动');
  assert.ok(/tailActive\.value/.test(otu), 'onTimeUpdate 尾段接管期间让位（不与尾段时钟打架）');
  assert.ok(/enterTailClock\(\)/.test(otu), 'onTimeUpdate 底轨放完转交尾段时钟');
  assert.ok(!/v\.pause\(\)/.test(otu), 'onTimeUpdate 不得再在底轨结尾直接 v.pause（那正是配乐/画中画被早停的根因）');

  // ④ 尾段时钟：纯函数定夺 + rAF 自走 + resume 交回底轨
  const tick = (ed.match(/function tailClockTick\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(tick, '必须能取到 tailClockTick 函数体');
  assert.ok(/tailClockStep\(/.test(tick), '尾段每帧调纯函数 tailClockStep 定夺（判定可门禁）');
  assert.ok(/requestAnimationFrame\(tailClockTick\)/.test(tick), '尾段时钟用 rAF 自走推播放头');
  assert.ok(/resumeBaseVideoPlayback\(\)/.test(tick), 'resume 分支交回底轨 <video>');

  // ⑤ enterTailClock：已到整条末尾就收尾、不空转；未到才立旗起时钟
  const enter = (ed.match(/function enterTailClock\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/timelineTotal\.value - EPS/.test(enter), 'enterTailClock 判「到整条末尾」才收尾（否则空转）');
  assert.ok(/tailActive\.value = true/.test(enter), 'enterTailClock 未到末尾时立旗起尾段时钟');

  // ⑥ 底轨 <video> 的 @pause/@ended 交 tail-aware 处理：尾段主动暂停不误停配乐、播到底轨结尾整条没完就续放
  assert.ok(/@pause="onPreviewPause"/.test(ed), '底轨 <video> @pause 交 onPreviewPause');
  assert.ok(/@ended="onPreviewEnded"/.test(ed), '底轨 <video> @ended 交 onPreviewEnded');
  const paused = (ed.match(/function onPreviewPause\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/if \(tailActive\.value\) return;/.test(paused), 'onPreviewPause：尾段主动暂停底轨时不改 playing（否则配乐跟着停）');
  const ended = (ed.match(/function onPreviewEnded\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/enterTailClock\(\)/.test(ended) && /timelineTotal\.value - EPS/.test(ended), 'onPreviewEnded：整条没放完就转尾段时钟续放');

  // ⑦ 退出剪辑器时停掉尾段时钟 rAF，杜绝泄漏
  const obu = (ed.match(/onBeforeUnmount\(\(\) => \{[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(/stopTailClock\(\)/.test(obu), 'onBeforeUnmount 必须停掉尾段时钟 rAF');

  // ⑧ 尾段播放中跳转（点标尺 / Home·End / 时间码 / ⏮⏭ 都经 seekTo）：先停尾段时钟，再从新位置重定「底轨/尾段」——
  //    否则尾段 rAF 以旧播放头继续爬，跳回视频段会留一张定格图空走（配乐尾巴里按 Home 尤其明显）。
  const seek = (ed.match(/function seekTo\(t: number\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(seek, '必须能取到 seekTo 函数体');
  assert.ok(/tailActive\.value/.test(seek) && /stopTailClock\(\)/.test(seek), 'seekTo 在尾段播放中跳转时必须先停尾段时钟（免旧播放头空爬）');
  assert.ok(/beginPlaybackAtPlayhead\(\)/.test(seek), 'seekTo 尾段跳转后必须从新位置重定播放（底轨有画面就接着播·只剩配乐就重起尾段）');
});

test('录屏创作·时间线·像素换算 + 吸附 timeToPx/pxToTime/snapTime：秒↔像素随缩放互换·近吸附远不吸', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  assert.strictEqual(T.timeToPx(3, 100), 300, '3秒 @100px/s = 300px');
  assert.strictEqual(T.pxToTime(300, 100), 3, '300px @100px/s = 3秒');
  assert.strictEqual(T.pxToTime(50, 0), 0, 'px/s 为0→返回0（绝不 NaN/Infinity）');

  assert.strictEqual(T.snapTime(4.03, [0, 4, 10], 0.1), 4, '4.03 在阈值0.1内→吸到4');
  assert.strictEqual(T.snapTime(4.5, [0, 4, 10], 0.1), 4.5, '4.5 离最近候选0.5>阈值→不吸·原样');
  assert.strictEqual(T.snapTime(1.2, [], 0.1), 1.2, '无候选→原样返回');
  assert.strictEqual(T.snapTime(0.05, [0, 4], 0.1), 0, '靠近0→吸到0（片头对齐）');
});

test('录屏创作·StudioEditor 专业剪辑器外壳：三区(预览/多轨时间线/属性)+顶部工具栏，且按领域模型真渲染真接线（绝非假壳）', () => {
  // 用户明令：录屏创作编辑页照第一张图（主流剪辑式专业时间线剪辑器）重做，替掉第二张图的竖排按钮列表。
  //   这一批把「外壳真的是剪辑器」钉死：必须 import 时间线纯核并用它建模型、按 timeToPx 定位片段块、播放头跟播放/点标尺跳转、
  //   播放头处分割真调 splitClipAt——绝不是画个好看的空壳（那就是「假装做了」）。改前必红：StudioEditor.vue 尚不存在时本条必红。
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 真的用领域模型建模型（不是自己另搞一套假数据）
  assert.ok(/from\s+['"]\.\.\/utils\/timeline['"]/.test(src), 'StudioEditor 必须 import 时间线领域模型纯核 ../utils/timeline（单一可信来源）');
  assert.ok(/createStudioProject\s*\(/.test(src), '必须用 createStudioProject 建项目（画布尺寸来自录像真实分辨率·出厂默认整片效果）');
  assert.ok(/addTrack\s*\(/.test(src) && /addClip\s*\(/.test(src), '必须用 addTrack/addClip 把录像作为首个片段真载入时间线');

  // 三大区 + 顶部工具栏（对齐第一张图的版式）
  assert.ok(/se-toolbar/.test(src), '必须有顶部工具栏区 .se-toolbar（素材/音频/文本/贴纸/特效/转场/字幕/调节…）');
  assert.ok(/se-preview/.test(src), '必须有中央预览区 .se-preview');
  assert.ok(/se-preview-video/.test(src) && /<video/.test(src), '预览区必须是真的 <video> 播放器 .se-preview-video（真播录像·不是占位图）');
  assert.ok(/se-timeline|se-tracks/.test(src), '必须有底部多轨时间线区 .se-timeline/.se-tracks');
  assert.ok(/se-clip/.test(src), '时间线里片段必须渲染成块 .se-clip（可选中/可操作）');
  assert.ok(/se-props/.test(src), '必须有右侧属性面板 .se-props（画面/音频/变速/动画/调整…）');
  assert.ok(/se-playhead/.test(src), '时间线必须有播放头 .se-playhead');

  // 真接线：片段块按 timeToPx 定位（缩放即变·不是写死像素）、播放头随播放走、点标尺跳转、分割真走纯核
  assert.ok(/timeToPx\s*\(/.test(src), '片段块位置/宽度必须用 timeToPx 按缩放现算（绝不写死像素·换缩放就错位那是假的）');
  assert.ok(/@timeupdate|timeupdate/.test(src), '预览播放时必须靠 <video> 的 timeupdate 驱动播放头前进（真同步）');
  assert.ok(/splitClipAt\s*\(/.test(src), '「在播放头处分割」必须真调 splitClipAt（证明界面↔模型闭环真的通·不是摆设按钮）');
  assert.ok(/pxPerSec/.test(src), '必须有 pxPerSec 缩放状态（时间线可放大缩小）');
});

test('录屏创作·StudioPanel 接入剪辑器入口：录完能进专业剪辑器·把刚录的视频(真实分辨率/时长)真喂进去', () => {
  // 编辑页重做要真接上录制产物：录完点入口→打开 StudioEditor→把 recUrl/真实宽高/时长喂进去建项目。
  //   绝不是新做个空编辑器晾在一边、跟刚录的视频接不上（那等于没接入）。
  const src = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import\s+StudioEditor\s+from\s+['"]\.\/StudioEditor\.vue['"]/.test(src), 'StudioPanel 必须引入 StudioEditor 组件');
  assert.ok(/<StudioEditor\b/.test(src), '必须在模板里挂载 <StudioEditor>（作为专业编辑页）');
  assert.ok(/editorOpen/.test(src), '必须有 editorOpen 状态控制进入/退出剪辑器');
  // 真把录像喂进去：video-url 绑 recUrl，且把真实宽高、时长一并传入（编辑器画布尺寸=录像分辨率）
  assert.ok(/:video-url=|:videoUrl=/.test(src), '必须把 recUrl 作为 video-url 传给 StudioEditor（真播刚录的这段）');
  assert.ok(/recUrl/.test(src), 'video-url 必须来自 recUrl（当前这段录像）');
  assert.ok(/:video-width=|:videoWidth=/.test(src) && /:video-height=|:videoHeight=/.test(src), '必须把录像真实宽高传进去（编辑器画布尺寸=录像分辨率·不是瞎猜）');
  assert.ok(/recW\b/.test(src) && /recH\b/.test(src), '必须保存录像真实宽高 recW/recH（录制开始时从屏幕轨真实设置读取·喂给编辑器画布）');
  assert.ok(/:video-duration=|:videoDuration=/.test(src), '必须把录像时长传进去（首个片段的时长）');
});

test('录屏创作·剪辑器编辑安全网：撤销/重做 + 删除/波纹删除，且所有编辑走统一 commit 进历史（真能反悔·不是单向砍）', () => {
  // 专业剪辑器的底线：任何一刀（分割/删除）都能撤销找回，撤多了能重做。开发文档§6.3「领域模型为单一可信来源·
  //   编辑动作以可回放方式记录，支撑撤销与重做」——这里靠「每次改动前把当前项目快照压栈」实现整份换回，绝不逐步逆操作。
  //   复用已在库的 pptUndoRedo 纯栈（不透明字符串快照＝JSON.stringify(project)），别再造一套。
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/from\s+['"]\.\.\/utils\/pptUndoRedo['"]/.test(src), '撤销/重做必须复用库内纯栈 ../utils/pptUndoRedo（别重造）');
  assert.ok(/pushCommit\s*\(/.test(src) && /popUndo\s*\(/.test(src) && /popRedo\s*\(/.test(src), '必须用 pushCommit/popUndo/popRedo 三个纯函数管历史');
  assert.ok(/JSON\.stringify\s*\(/.test(src) && /JSON\.parse\s*\(/.test(src), '快照必须 JSON.stringify(project) 压栈、撤销/重做时 JSON.parse 整份换回（领域模型单一可信来源）');
  assert.ok(/function\s+commit\s*\(|const\s+commit\s*=/.test(src), '必须有统一 commit() 落定改动（改前压栈、清空未来链）——所有编辑都从这一个口出去');
  assert.ok(/commit\s*\(\s*splitClipAt\s*\(/.test(src), '分割必须走 commit(splitClipAt(...))（这样才可撤销）');
  // 删除 / 波纹删除已支持多选批量（用户 2026-07-17）：用 removeClip / rippleDelete 逐段构出新工程、只 commit 一次（一步可撤销找回·单选就 1 段）
  const rmFn = (src.match(/function removeSelected\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/removeClip\s*\(/.test(rmFn) && /commit\s*\(/.test(rmFn), '删除必须用 removeClip 构出新工程再 commit（可撤销找回·多选时一次删一批只 commit 一次）');
  const rpFn = (src.match(/function rippleDeleteSelected\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/rippleDelete\s*\(/.test(rpFn) && /commit\s*\(/.test(rpFn), '波纹删除必须用 rippleDelete 构出新工程再 commit（可撤销找回·多选时一次删一批只 commit 一次）');
  assert.ok(/function\s+undo\s*\(|const\s+undo\s*=/.test(src), '必须有 undo() 撤销');
  assert.ok(/function\s+redo\s*\(|const\s+redo\s*=/.test(src), '必须有 redo() 重做');
  assert.ok(/canUndo/.test(src) && /canRedo/.test(src), '必须有 canUndo/canRedo 决定按钮可用态（没得撤销就置灰·不摆假按钮）');
  assert.ok(/↶|撤销/.test(src) && /↷|重做/.test(src), '时间线工具条必须有「撤销」「重做」按钮');
  assert.ok(/删除/.test(src), '必须有「删除」选中片段的按钮');
});

test('录屏创作·时间线直接操作：片段可拖拽移动＋拖边缘裁剪，带吸附，每次落定走 commit 可撤销（专业剪辑器的核心手感）', () => {
  // 第一张参考图（主流剪辑式）的核心手感＝在时间线上「直接拖」：拖片段体平移、拖左右边缘裁头裁尾，且吸附到播放头/相邻片段边缘/0 点。
  //   开发文档§6.3「领域模型为单一可信来源」——这三种拖拽都必须翻译成对模型的纯操作 moveClip/trimClipStart/trimClipEnd，
  //   落定时走统一 commit（改前压栈），所以每一拖都能撤销。绝不就地改 clip 字段（那样撤销/重做就废了）。
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 真复用领域模型纯核的三个位移/裁剪函数（别在组件里另写一套几何）
  assert.ok(/\bmoveClip\b/.test(src), '拖动平移必须复用 timeline 的 moveClip（纯函数·返回新项目）');
  assert.ok(/\btrimClipStart\b/.test(src), '拖左边缘裁头必须复用 timeline 的 trimClipStart');
  assert.ok(/\btrimClipEnd\b/.test(src), '拖右边缘裁尾必须复用 timeline 的 trimClipEnd');
  assert.ok(/from\s+['"]\.\.\/utils\/timeline['"]/.test(src), '这三个函数必须从 ../utils/timeline 导入（单一可信来源）');
  // 吸附：拖到播放头/相邻片段边缘/0 点附近要「咬」上去（专业剪辑器的对齐手感）
  assert.ok(/\bsnapTime\b/.test(src), '拖拽落点必须过 snapTime 吸附（对齐播放头/相邻片段边缘/0 点）');
  // 三种拖拽的结果都必须经由 commit(...) 落定——这样才可撤销（铁律：不可绕过 commit 直接改 project）
  assert.ok(/commit\w*\s*\([^)]*moveClip\s*\(/.test(src), '拖动平移落定必须走 commit(moveClip(...))（可撤销）');
  assert.ok(/commit\w*\s*\([^)]*trimClipStart\s*\(/.test(src), '裁头落定必须走 commit(trimClipStart(...))（可撤销）');
  assert.ok(/commit\w*\s*\([^)]*trimClipEnd\s*\(/.test(src), '裁尾落定必须走 commit(trimClipEnd(...))（可撤销）');
  // 上下拖片段换轨（REQ D·用户 2026-07-16「视频/音频/画中画/图片都可任意上下拖到别的轨道」）：拖片段体时若纵向落到「别的同类轨」上就换轨，
  //   复用纯核 moveClipToTrack（跨类型自动拒·同轨退化平移）、落定同样走 commit 可撤销；靠各轨 DOM 的 data-track-id + 指针 clientY 命中目标轨；正拖上去的目标轨高亮 is-drop-over。
  assert.ok(/\bmoveClipToTrack\b/.test(src), '上下拖换轨必须复用 timeline 的 moveClipToTrack（纯函数·跨类型轨自动拒·同轨退化平移）');
  assert.ok(/commit\w*\s*\([\s\S]{0,80}moveClipToTrack\s*\(/.test(src), '换轨落定必须走 commit(moveClipToTrack(...))（与平移/裁剪同样可撤销）');
  assert.ok(/data-track-id/.test(src), '每条轨必须带 data-track-id（上下拖时按各轨 DOM 纵向范围命中「指针此刻在哪条轨」）');
  assert.ok(/dropTrackIdAt/.test(src) && /clientY/.test(src), '必须有按 clientY 命中目标轨的 dropTrackIdAt（只认同类型轨·跨类型不作换轨目标·退回同轨平移）');
  assert.ok(/is-drop-over/.test(src), '正被拖上去的目标同类轨必须整条高亮 is-drop-over（落哪一目了然）');
  // 片段右键菜单（REQ·用户 2026-07-16「右键也能编辑这段素材」·主流剪辑式）：右键任一片段＝先选中它（右侧属性面板随即显示这段属性）、
  //   再在光标处弹出「针对这段」的操作菜单；每一项复用现成真操作（分割 / 复制一份 / 去声·复原 / 删除 / 波纹删除 / 字幕改字），绝不摆做不到的假项。
  assert.ok(/@contextmenu[.\w]*="openClipMenu\(/.test(src), '每个片段必须挂 @contextmenu＝openClipMenu（右键弹出这段的操作菜单）');
  assert.ok(/function\s+openClipMenu[\s\S]{0,220}selectClip\(/.test(src), 'openClipMenu 必须先 selectClip 选中这段（右键即选中·右侧属性面板随即显示这段属性）');
  assert.ok(/e\.button\s*!==\s*0/.test(src), 'beginDrag 必须只认左键（e.button!==0 直接 return）——右键唤菜单绝不顺手把片段拖歪');
  assert.ok(/\bduplicateClip\b/.test(src), '「复制一份」必须复用 timeline 的 duplicateClip（纯函数·防 id 撞车·深拷 effects/box/style）');
  assert.ok(/clipMenuAct\(\s*'split'\s*\)/.test(src) && /clipMenuAct\(\s*'duplicate'\s*\)/.test(src) && /clipMenuAct\(\s*'delete'\s*\)/.test(src) && /clipMenuAct\(\s*'rippleDelete'\s*\)/.test(src), '菜单必须给出分割 / 复制一份 / 删除 / 波纹删除四项（都走 clipMenuAct 复用现成真操作）');
  assert.ok(/clipMenuAct\(\s*'toggleMute'\s*\)/.test(src), '视频/音频片段的菜单必须能「去掉声音 / 恢复声音」（复用片段 mute 效果·可撤销·导出真烧）');
  assert.ok(/<Teleport\s+to="body">/.test(src), '右键菜单必须 Teleport 到 body（position:fixed 盖满整屏·绝不被时间线的裁剪/横向滚动截住点不到）');
  assert.ok(/se-clipmenu-backdrop[\s\S]{0,200}@pointerdown="closeClipMenu"/.test(src), '菜单必须有整屏透明遮罩·点空白即 closeClipMenu 关掉');
  assert.ok(/function\s+onClipMenuKey[\s\S]{0,140}Escape/.test(src) && /removeEventListener\('keydown',\s*onClipMenuKey,\s*true\)/.test(src), '菜单必须支持 Esc 关闭、且关闭/卸载时摘掉该键盘监听（捕获段监听摘除必须带 capture 标记·不泄漏）');
  // 右侧属性面板·选中素材即在「红框处」显这段的编辑控件（REQ·用户 2026-07-16「选中素材右侧出现这个素材的编辑页面」）：只上真实、导出真认的控件——
  //   变速（与左侧「画面变换」同一套 SPEED_PRESETS/pickSpeed/selSpeedRate·单一可信来源·两处联动不各造一套）、
  //   画中画位置/大小（applyBox→setClipBox·与预览拖窗体/拖四角同一处写回·可撤销）；判定是否画中画复用纯核 isOverlayClip（与导出合成同一套底轨/叠加划分）。
  //   旋转/圆角/不透明度等导出暂不支持→绝不摆做不到的假控件（净室诚实·5g 从根上不引入）。
  assert.ok(/\bisOverlayClip\b/.test(src), '判定「选中的是不是画中画片段」必须复用 timeline 纯核 isOverlayClip（与导出合成同一套底轨/叠加划分·绝不各判各的）');
  assert.ok(/selIsPip[\s\S]{0,90}isOverlayClip\s*\(/.test(src), 'selIsPip 必须由 isOverlayClip 判定（第 2+ 条视频轨才是画中画·底轨不显位置/大小）');
  assert.ok(/se-field-speed/.test(src), '右侧属性面板必须有「变速」一行（se-field-speed·选中非字幕段即可调倍率）');
  assert.ok(/se-field-speed[\s\S]{0,500}v-for="sp in SPEED_PRESETS"[\s\S]{0,300}pickSpeed\(sp\.f\)/.test(src), '右侧「变速」必须复用左侧同一套 SPEED_PRESETS/pickSpeed（单一可信来源·两处联动不各造一套）');
  assert.ok(/se-field-speed[\s\S]{0,400}:class="\{ on: selSpeedRate === sp\.f \}"/.test(src), '变速按钮必须按 selSpeedRate 高亮当前档（哪档亮＝这段正走哪个倍率·与左侧同步）');
  assert.ok(/v-if="selBox"/.test(src), '「画中画位置/大小」这组控件必须仅在 selBox 存在（＝选中的是画中画片段）时才显示——底轨/音频/字幕段不摆这组没用的控件');
  assert.ok(/applyBoxPct\(\s*'x'/.test(src) && /applyBoxPct\(\s*'y'/.test(src) && /applyBoxPct\(\s*'w'/.test(src) && /applyBoxPct\(\s*'h'/.test(src), '画中画「位置(横/纵)+大小(宽/高)」四个数值框必须分别写回 x/y/w/h（百分比→归一）');
  assert.ok(/function\s+applyBox\b[\s\S]{0,120}setClipBox\s*\(/.test(src), 'applyBox 必须复用纯核 setClipBox 写回叠加框（自动收口画布内·与预览拖拽同一处·可撤销）');
  // 拖拽需要在 window 上跟踪 pointermove/pointerup（按下片段后，鼠标移出片段也要能继续拖、松手才落定）
  assert.ok(/pointermove/.test(src), '必须监听 pointermove 跟踪拖拽过程（移出片段也不丢）');
  assert.ok(/pointerup/.test(src), '必须监听 pointerup 结束拖拽并落定（松手才 commit·拖动过程中不反复进历史）');
  // 片段两侧要有可抓的裁剪把手（拖它＝裁剪·拖片段体＝平移）
  assert.ok(/se-clip-handle/.test(src), '片段两侧必须有裁剪把手 se-clip-handle（左右各一·抓它拖＝裁头/裁尾）');
  // 诚实边界：画中画（叠加轨）合成已端到端接通（素材面板「画中画」钮 / 画中画落区→新建叠加轨→分层预览→合成导出各带原声混音），
  //   预览里「拖动改位 / 拖四角缩放」也已接通（REQ 4e·松手落定可撤销）。这条用户可见的「导出说明」(se-export-note)如实讲清：
  //   主视频轨顺拼 + 叠加轨叠成画中画、小窗可拖动改位/缩放，仅剩「旋转/透明度」等更花的画面变换未接——绝不夸大、也不谎称尚未接入。
  //   Loop 4 曾在预览区下方挂 se-preview-note，a43ee49 清理界面时删去——预览既已跟随时间线，honesty 由导出说明统一承载（同一诚实只留一处）。
  assert.ok(/se-export-note/.test(src), '必须保留用户可见的导出诚实说明 se-export-note（承载画中画能力与「旋转/透明度暂未接入」这条边界）');
  assert.ok(/画中画/.test(src), '导出诚实说明必须点明已能「画中画」（叠加轨叠成小窗·端到端可达·不再谎称尚未接入）');
  assert.ok(/拖动改位|拖.{0,4}缩放|拖四角/.test(src), '导出诚实说明必须点明画中画小窗已能「预览里拖动改位/拖四角缩放」（REQ 4e 已接通·如实讲清能力）');
  assert.ok(/旋转|透明度/.test(src), '导出诚实说明必须如实标出仅剩「旋转/透明度」等更花的变换未接（边界不夸大·也不再谎称拖拽改位/缩放尚未接入）');
});

test('录屏创作·预览真正跟随时间线：拖播放头/编辑后按 sourceTimeAt 取帧定格，播放时单轨跨剪辑点顺放（不再原片直播）', () => {
  // Loop 4 只做了时间线编辑、预览仍原片直播；Loop 5 补上「预览跟随时间线」这一步：
  //   站在时间轴某刻 t，靠 sourceTimeAt 算出「该显示哪个素材的第几秒」→ 把 <video>.currentTime 定到那一帧。
  //   拖播放头(点标尺)、任何编辑落定(commitFrom)之后，预览都要立刻定格到新时间线上的取帧——所见即所改。
  //   播放时是「单轨顺放」：录像时钟前进→映射回播放头(clip.start + (currentTime − clip.inPoint))，走到片尾就跳到下一段片头。
  //   诚实：单轨(单素材)已真跟随；多轨叠加的合成预览仍未接——诚实注必须点明，绝不夸大成已能叠放合成。
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 预览取帧真复用领域模型纯核 sourceTimeAt（别在组件里另算一套几何）
  assert.ok(/\bsourceTimeAt\b/.test(src), '预览取帧必须复用 timeline 的 sourceTimeAt（顶层活跃片段→素材取帧时间·单一可信来源）');
  assert.ok(/from\s+['"]\.\.\/utils\/timeline['"]/.test(src), 'sourceTimeAt 必须从 ../utils/timeline 导入');
  // 有一个把播放头映射到预览取帧的函数，且真的据 sourceTimeAt 的取帧时间设 <video>.currentTime
  assert.ok(/function\s+syncPreview\w*\s*\(|const\s+syncPreview\w*\s*=/.test(src), '必须有 syncPreview…() 把播放头处的取帧时间同步给预览');
  assert.ok(/sourceTimeAt\s*\([\s\S]{0,240}\.currentTime\s*=/.test(src), '必须据 sourceTimeAt(...) 的取帧时间设置 <video>.currentTime（真按时间线取帧·不是原样跟录像时钟走）');
  // 拖播放头(点标尺 seekFromEvent)之后要立刻按时间线取帧定格预览——经统一的 seekTo 汇流（seekTo 内部据 sourceTimeAt 定格·键盘导航也走这条路）
  assert.ok(/function\s+seekFromEvent[\s\S]{0,700}\bseekTo\s*\(/.test(src), '点标尺/拖播放头(seekFromEvent)后必须经 seekTo 跳播放头（统一汇流）');
  assert.ok(/function\s+seekTo[\s\S]{0,800}syncPreview\w*\s*\(/.test(src), 'seekTo 内部（暂停态跳转）必须调 syncPreview 让预览定格到该时刻的取帧（点标尺/键盘导航共用同一条路）');
  // 任何编辑落定(commitFrom)之后也要刷新预览到新时间线的取帧（所见即所改·不停留在旧帧）
  assert.ok(/function\s+commitFrom[\s\S]{0,500}syncPreview\w*\s*\(/.test(src), '编辑落定(commitFrom)后必须调 syncPreview 把预览刷到新时间线的取帧');
  // 播放时把录像时钟映射回时间线播放头：clip.start + (currentTime − clip.inPoint)——这是「跟随时间线」的关键换算
  assert.ok(/\.start\s*\+\s*\(\s*[\w.]*currentTime\s*-\s*[\w.]*\.inPoint\s*\)/.test(src), '播放时必须把录像时钟映射回播放头：clip.start + (video.currentTime − clip.inPoint)');
  // 单轨顺放：走到片尾要跳到下一段片头（跨剪辑点连续播·不是播到底或卡住）
  assert.ok(/nextClip|jumpToNext|advanceTo|下一段|下一个片段/.test(src), '播放到片尾必须跳到下一段片头（单轨跨剪辑点顺放）');
  // 诚实边界：单轨预览已真跟随时间线；画中画（叠加轨）合成也已端到端接通并有分层预览、小窗还能在预览里拖动改位/拖四角缩放（REQ 4e）——这条边界由用户可见的「导出说明」(se-export-note)如实承载，仅剩「旋转/透明度」等更花的变换未接，绝不夸大也不谎称尚未接入。
  //   历史上此处曾断言预览区的 se-preview-note，a43ee49 清界面时删去那段文字；预览既已跟随时间线，honesty 统一落在导出说明里（同一诚实只留一处·不再预览/导出各挂一份）。
  assert.ok(/se-export-note/.test(src), '必须保留用户可见的导出诚实说明 se-export-note（承载画中画能力与「旋转/透明度暂未接入」这条边界）');
  assert.ok(/画中画/.test(src), '导出诚实说明必须点明已能「画中画」（叠加轨叠成小窗·合成导出各带原声·不再谎称尚未接入）');
});

test('录屏创作·时间线导出·段清单纯函数 timelineExportSegments：取首个视频轨·按起点排序·映射成素材区间[inPoint,inPoint+duration]·空档不产段·无视频轨为空', async () => {
  // Loop 6「按时间线导出成片」的地基：把时间线视频轨的每个片段翻译成「该从素材里切哪一段」（源内时间 [inPoint, inPoint+duration]），
  //   按时间线起点顺序排好，交给 ffmpeg 逐段 trim+concat。诚实边界 v1：只单轨——空档不产黑场、多轨叠加/画面变换不纳入。
  //   纯函数、零 DOM，改前必红：timeline.ts 尚无此函数时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // 原片未裁未移：段＝[0, duration]
  let r = T.addTrack(T.createProject(1280, 720), 'video');
  let p = T.addClip(r.project, r.trackId, { id: 'c0', materialId: 'm', start: 0, duration: 8, inPoint: 0 });
  assert.deepStrictEqual(T.timelineExportSegments(p), [{ start: 0, end: 8 }], '整段原片→素材区间[0,8]');

  // 裁过头（inPoint≠0）：段沿入点顺延＝[inPoint, inPoint+duration]（切的是素材里那一段·与时间线坐标 start 无关）
  r = T.addTrack(T.createProject(1280, 720), 'video');
  p = T.addClip(r.project, r.trackId, { id: 'c1', materialId: 'm', start: 3, duration: 5, inPoint: 2 });
  assert.deepStrictEqual(T.timelineExportSegments(p), [{ start: 2, end: 7 }], '裁头片→取素材[入点2, 2+5=7]（源内时间·不是时间线 start）');

  // 多段乱序：按时间线起点排序后再映射（导出顺序＝时间线从左到右）
  let q = T.createProject(1280, 720);
  const vt = T.addTrack(q, 'video'); q = vt.project;
  q = T.addClip(q, vt.trackId, { id: 'late', materialId: 'm', start: 20, duration: 4, inPoint: 10 });
  q = T.addClip(q, vt.trackId, { id: 'early', materialId: 'm', start: 5, duration: 3, inPoint: 0 });
  assert.deepStrictEqual(
    T.timelineExportSegments(q),
    [{ start: 0, end: 3 }, { start: 10, end: 14 }],
    '按时间线起点排序：先 early([0,3]) 再 late([10,14])——导出顺序＝时间线从左到右',
  );

  // 零时长片段丢掉（切不出东西·别产零长段）
  r = T.addTrack(T.createProject(1280, 720), 'video');
  p = T.addClip(r.project, r.trackId, { id: 'z', materialId: 'm', start: 0, duration: 0, inPoint: 1 });
  assert.deepStrictEqual(T.timelineExportSegments(p), [], '零时长片段→不产段');

  // 无视频轨（只有音频轨）/空项目 → 空清单（v1 只导视频轨）
  const au = T.addTrack(T.createProject(1280, 720), 'audio');
  assert.deepStrictEqual(T.timelineExportSegments(au.project), [], '没有视频轨→空清单（v1 只单视频轨顺拼）');
  assert.deepStrictEqual(T.timelineExportSegments(T.createProject(1280, 720)), [], '空项目→空清单');
});

test('录屏创作·多素材时间线导出·计划纯函数 timelineExportPlanMulti：取首个视频轨·按起点排序·收集用到的不同素材(首现为序)·每段映射成[素材序号,起,止,效果?]·序号紧凑·零时长丢·无轨为空', async () => {
  // 多素材拼接导出的地基：不再假设「全时间线只有一条源」，而是收集视频轨里真正用到的不同素材（clip.materialId），
  //   把每段翻译成 [取自第几个素材, 素材内起, 素材内止, 效果?]。上层据 materialIds.length 决定走单素材直传（<=1·零回归）还是多素材拼接（>=2）。
  //   与单素材版 timelineExportSegments 同一套坐标口径（源内时间·时长<=0 丢·挂了效果随行）。纯函数、零 DOM。改前必红：timeline.ts 尚无此函数时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // 单素材：materialIds 只一条·段是三元 [0, 起, 止]（序号 0）
  let r = T.addTrack(T.createProject(1280, 720), 'video');
  let p = T.addClip(r.project, r.trackId, { id: 'c0', materialId: 'm', start: 0, duration: 8, inPoint: 0 });
  assert.deepStrictEqual(T.timelineExportPlanMulti(p), { materialIds: ['m'], segments: [[0, 0, 8]] }, '单素材→materialIds=[m]·段=[[0,0,8]]（源内区间·序号 0）');

  // 裁头片：段沿入点顺延 [inPoint, inPoint+duration]（与单素材版同口径·只多认序号）
  r = T.addTrack(T.createProject(1280, 720), 'video');
  p = T.addClip(r.project, r.trackId, { id: 'c1', materialId: 'm', start: 3, duration: 5, inPoint: 2 });
  assert.deepStrictEqual(T.timelineExportPlanMulti(p), { materialIds: ['m'], segments: [[0, 2, 7]] }, '裁头片→段=[[0,2,7]]（素材内[入点2,7]·序号 0）');

  // 多素材·乱序·序号按「排序后首次出现」紧凑分配：时间线上 mB(start5) 在 mA(start20) 前 → materialIds=[mB,mA]
  let q = T.createProject(1280, 720);
  const vt = T.addTrack(q, 'video'); q = vt.project;
  q = T.addClip(q, vt.trackId, { id: 'late', materialId: 'mA', start: 20, duration: 4, inPoint: 10 });
  q = T.addClip(q, vt.trackId, { id: 'early', materialId: 'mB', start: 5, duration: 3, inPoint: 0 });
  assert.deepStrictEqual(
    T.timelineExportPlanMulti(q),
    { materialIds: ['mB', 'mA'], segments: [[0, 0, 3], [1, 10, 14]] },
    '按时间线起点排序后：先 early(mB→序号0,[0,3]) 再 late(mA→序号1,[10,14])·materialIds 按首现为序',
  );

  // 同一素材被多段引用：序号复用同一个·不重复登记（紧凑连续）
  let s = T.createProject(1280, 720);
  const st = T.addTrack(s, 'video'); s = st.project;
  s = T.addClip(s, st.trackId, { id: 'a', materialId: 'x', start: 0, duration: 2, inPoint: 0 });
  s = T.addClip(s, st.trackId, { id: 'b', materialId: 'y', start: 2, duration: 2, inPoint: 0 });
  s = T.addClip(s, st.trackId, { id: 'c', materialId: 'x', start: 4, duration: 2, inPoint: 5 });
  assert.deepStrictEqual(
    T.timelineExportPlanMulti(s),
    { materialIds: ['x', 'y'], segments: [[0, 0, 2], [1, 0, 2], [0, 5, 7]] },
    '素材 x 被第1、3段共用→都用序号0·y 用序号1·materialIds=[x,y] 不重复',
  );

  // 挂了效果→四元带 effects 链（与单素材版随行口径一致·只多认序号）
  const withEff = T.setClipEffect(p, 'c1', 'mute');
  assert.deepStrictEqual(T.timelineExportPlanMulti(withEff), { materialIds: ['m'], segments: [[0, 2, 7, [{ type: 'mute' }]]] }, '挂 mute→段第4位带效果链 [[0,2,7,[{mute}]]]');

  // 零时长段丢掉·无视频轨/空项目→空计划（那条素材也不登记·序号紧凑）
  r = T.addTrack(T.createProject(1280, 720), 'video');
  p = T.addClip(r.project, r.trackId, { id: 'z', materialId: 'm', start: 0, duration: 0, inPoint: 1 });
  assert.deepStrictEqual(T.timelineExportPlanMulti(p), { materialIds: [], segments: [] }, '零时长段→整份空计划');
  const au2 = T.addTrack(T.createProject(1280, 720), 'audio');
  assert.deepStrictEqual(T.timelineExportPlanMulti(au2.project), { materialIds: [], segments: [] }, '没有视频轨→空计划');
  assert.deepStrictEqual(T.timelineExportPlanMulti(T.createProject(1280, 720)), { materialIds: [], segments: [] }, '空项目→空计划');

  // 与单素材版口径一致：把计划段的序号去掉后·区间应与 timelineExportSegments 逐段对应（同一逻辑·不各算各的）
  const single = T.timelineExportSegments(q);
  const planIntervals = T.timelineExportPlanMulti(q).segments.map((seg: any) => ({ start: seg[1], end: seg[2] }));
  assert.deepStrictEqual(planIntervals, single, '计划段的[起,止]与 timelineExportSegments 逐段一致（多素材只是多认了「取自第几个素材」这一维）');
});

test('录屏创作·画中画合成导出·计划纯函数 timelineExportPlanComposite：第一条视频轨当底轨·其余视频轨当叠加层·共用一份 materialIds·叠加层时间线起点映射到成片时间·缺省右上角框·单视频轨与多素材版逐字一致（零回归）', async () => {
  // 用户第 4 件需求「叠加轨＝画中画」的导出地基：不再只顺拼底轨，而是把第 2、3… 条视频轨当叠加层逐层叠到底轨上。
  //   底轨段（timelineExportPlanMulti 同口径·同为第一条视频轨）+ 叠加层清单（{source,s,e,t,x,y,w,h}·与引擎 _overlay_parts/后端 parseOverlays 同一套字段）共用同一份 materialIds。
  //   叠加层 t＝该片段时间线起点映射到「成片时间轴」（底轨空档被压掉·故成片时间≠时间线时间）；叠加框缺省右上角小窗、之后可在预览里拖拽改位/缩放（REQ 4e·已接通·resolveOverlayBox 统一读）。纯函数、零 DOM。
  //   改前必红：timeline.ts 尚无 timelineExportPlanComposite / DEFAULT_PIP_BOX / resolveOverlayBox 时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // ① 单视频轨→无叠加层·与多素材版底轨口径逐字一致（零回归的定盘星）
  const one = T.addTrack(T.createProject(1280, 720), 'video');
  const po = T.addClip(one.project, one.trackId, { id: 'c0', materialId: 'm', start: 0, duration: 8, inPoint: 0 });
  const comp1 = T.timelineExportPlanComposite(po);
  assert.deepStrictEqual(comp1, { materialIds: ['m'], segments: [[0, 0, 8]], overlays: [], audios: [], leadGapS: 0 }, '单视频轨→materialIds=[m]·底轨段[[0,0,8]]·overlays/audios 空·leadGapS=0');
  assert.deepStrictEqual({ materialIds: comp1.materialIds, segments: comp1.segments }, T.timelineExportPlanMulti(po), '单视频轨时·合成计划的底轨(materialIds/segments)与 timelineExportPlanMulti 逐字一致（同一底轨口径·不各算各的）');

  // ② 底轨 + 一条叠加轨（最常见的画中画）：底轨从 0 连续→时间线起点映射到成片恒等（t=10）·缺省右上角框
  let q = T.createProject(1280, 720);
  const bt = T.addTrack(q, 'video'); q = bt.project;                         // 第一条视频轨＝底轨
  q = T.addClip(q, bt.trackId, { id: 'b0', materialId: 'base', start: 0, duration: 60, inPoint: 0 });
  const ot = T.addTrack(q, 'video'); q = ot.project;                        // 第二条视频轨＝叠加层
  q = T.addClip(q, ot.trackId, { id: 'o0', materialId: 'cam', start: 10, duration: 15, inPoint: 0 });
  const comp2 = T.timelineExportPlanComposite(q);
  assert.deepStrictEqual(comp2, {
    materialIds: ['base', 'cam'],
    segments: [[0, 0, 60]],
    overlays: [{ source: 1, s: 0, e: 15, t: 10, x: 0.64, y: 0.05, w: 0.32, h: 0.32 }],
    audios: [],
    leadGapS: 0,
  }, '底轨 base 顺拼 + 叠加层 cam：materialIds=[base,cam]·底轨段[[0,0,60]]·叠加层 source=1·素材内[0,15]·t=10（底轨从0连续故时间线→成片恒等）·缺省右上角框·无独立音频轨');
  // 底轨段仍与多素材版逐字一致（都取第一条视频轨·底轨口径单一可信来源）
  assert.deepStrictEqual(comp2.segments, T.timelineExportPlanMulti(q).segments, '有叠加轨时·合成底轨段与 timelineExportPlanMulti 段逐字一致（同为第一条视频轨）');

  // ③ 叠加层时间线起点→成片时间映射（底轨有空档·被压掉）：段内线性 / 空档贴下段起点 / 末段后贴结尾
  let g = T.createProject(1280, 720);
  const gb = T.addTrack(g, 'video'); g = gb.project;
  g = T.addClip(g, gb.trackId, { id: 'A', materialId: 'base', start: 0, duration: 5, inPoint: 0 });   // 时间线[0,5]→成片[0,5]
  g = T.addClip(g, gb.trackId, { id: 'B', materialId: 'base', start: 10, duration: 10, inPoint: 0 });  // 时间线[10,20]→成片[5,15]（空档5..10被压）
  const gov = T.addTrack(g, 'video'); g = gov.project;
  g = T.addClip(g, gov.trackId, { id: 'ov1', materialId: 'cam', start: 3, duration: 1, inPoint: 0 });   // 落 A 段内→0+(3-0)=3
  g = T.addClip(g, gov.trackId, { id: 'ov2', materialId: 'cam', start: 7, duration: 1, inPoint: 0 });   // 落空档5..10→贴下段B成片起点=5
  g = T.addClip(g, gov.trackId, { id: 'ov3', materialId: 'cam', start: 12, duration: 1, inPoint: 0 });  // 落 B 段内(偏移2)→5+2=7
  g = T.addClip(g, gov.trackId, { id: 'ov4', materialId: 'cam', start: 25, duration: 1, inPoint: 0 });  // 落末段B(结束时间线20)之后→贴成片结尾=15
  const compG = T.timelineExportPlanComposite(g);
  assert.deepStrictEqual(compG.segments, [[0, 0, 5], [0, 0, 10]], '底轨两段同素材 base·序号复用0');
  assert.deepStrictEqual(compG.overlays.map((o: any) => o.t), [3, 5, 7, 15], '时间线→成片映射：段内线性(3→3)·空档贴下段起点(7→5)·段内(12→7)·末段后贴结尾(25→15)');
  assert.deepStrictEqual(compG.overlays.map((o: any) => o.source), [1, 1, 1, 1], '四条叠加层同素材 cam·序号复用1（base先登记0）');

  // ④ 多条叠加轨（第2、3条视频轨）：按轨序自下而上收（第2轨先＝更下层·第3轨后＝最顶层）·各读自己的 box
  let m = T.createProject(1000, 1000);
  const mb = T.addTrack(m, 'video'); m = mb.project;
  m = T.addClip(m, mb.trackId, { id: 'base0', materialId: 'B', start: 0, duration: 30, inPoint: 0 });
  const mo1 = T.addTrack(m, 'video'); m = mo1.project;                                                   // 第2条视频轨（更下层叠加）
  m = T.addClip(m, mo1.trackId, { id: 'lower', materialId: 'L', start: 0, duration: 5, inPoint: 0, box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } });
  const mo2 = T.addTrack(m, 'video'); m = mo2.project;                                                   // 第3条视频轨（最顶层叠加）
  m = T.addClip(m, mo2.trackId, { id: 'upper', materialId: 'U', start: 0, duration: 5, inPoint: 0 });
  const pm = T.timelineExportPlanComposite(m);
  assert.deepStrictEqual(pm.materialIds, ['B', 'L', 'U'], 'materialIds＝底轨B先·再第2轨L·再第3轨U（叠加层按轨序2→3收·序号紧凑）');
  assert.strictEqual(pm.overlays.length, 2, '两条叠加层');
  assert.strictEqual(pm.overlays[0].source, 1, '先收第2轨(L·序号1·画在更下层)');
  assert.deepStrictEqual({ x: pm.overlays[0].x, y: pm.overlays[0].y, w: pm.overlays[0].w, h: pm.overlays[0].h }, { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, '第2轨叠加层读它自己挂的 box');
  assert.strictEqual(pm.overlays[1].source, 2, '后收第3轨(U·序号2·最后叠＝画在最顶层·与引擎 build_overlay_chain 后叠者在上对齐)');
  assert.deepStrictEqual({ x: pm.overlays[1].x, y: pm.overlays[1].y, w: pm.overlays[1].w, h: pm.overlays[1].h }, T.DEFAULT_PIP_BOX, '第3轨叠加层没设 box→缺省右上角框 DEFAULT_PIP_BOX');

  // ⑤ 叠加层复用底轨同素材→序号复用不重复登记；零时长叠加段丢掉（其素材也不登记）
  let s = T.createProject(1280, 720);
  const sb = T.addTrack(s, 'video'); s = sb.project;
  s = T.addClip(s, sb.trackId, { id: 'sb0', materialId: 'shared', start: 0, duration: 10, inPoint: 0 });
  const so = T.addTrack(s, 'video'); s = so.project;
  s = T.addClip(s, so.trackId, { id: 'reuse', materialId: 'shared', start: 2, duration: 4, inPoint: 1 });   // 复用底轨同素材
  s = T.addClip(s, so.trackId, { id: 'zero', materialId: 'other', start: 3, duration: 0, inPoint: 0 });      // 零时长→丢
  const ps = T.timelineExportPlanComposite(s);
  assert.deepStrictEqual(ps.materialIds, ['shared'], '叠加层复用底轨 shared→不重复登记·序号复用0；零时长叠加段丢掉·其素材 other 也不登记');
  assert.strictEqual(ps.overlays.length, 1, '零时长叠加段丢掉');
  assert.strictEqual(ps.overlays[0].source, 0, '复用底轨 shared 的序号0');
  assert.deepStrictEqual([ps.overlays[0].s, ps.overlays[0].e], [1, 5], '素材内区间[入点1, 1+4=5]');

  // ⑥ 脏 box（越界/非有限/缺字段）→逐轴安全退默认或夹紧，绝不抛（resolveOverlayBox 单一可信来源）
  let d = T.createProject(1280, 720);
  const db = T.addTrack(d, 'video'); d = db.project;
  d = T.addClip(d, db.trackId, { id: 'd0', materialId: 'B', start: 0, duration: 10, inPoint: 0 });
  const dov = T.addTrack(d, 'video'); d = dov.project;
  d = T.addClip(d, dov.trackId, { id: 'dov0', materialId: 'C', start: 0, duration: 3, inPoint: 0, box: ({ x: 2, y: NaN, h: -1 } as any) });  // x越界·y非有限·w缺·h负
  const pd = T.timelineExportPlanComposite(d);
  const ov6 = pd.overlays[0];
  // 没放大的框（w=0.32<1）x 越界 → 收口到 1−w（贴右边、整框留在画布内·与写侧 setClipBox 同口径·clampBoxPos 收口）；1−0.32 是浮点数故按容差比
  assert.ok(Math.abs(ov6.x - (1 - 0.32)) < 1e-9, 'x=2 越界→夹到 1−w（没放大的框留在画布内）');
  assert.deepStrictEqual({ y: ov6.y, w: ov6.w, h: ov6.h }, { y: 0.05, w: 0.32, h: 0.02 }, '脏 box 逐轴规整：y=NaN退默认0.05·w缺退默认0.32·h=-1夹到下限0.02');

  // ⑦ 无视频轨 / 空项目→空计划（四项皆空·上层据此如实告知没有可导出的片段）。注意：没有底轨视频垫底时·连音频轨也不收（合成必须先有底面·audio-only 不走此路）
  const au = T.addTrack(T.createProject(1280, 720), 'audio');
  const au2 = T.addClip(au.project, au.trackId, { id: 'lonely', materialId: 'voice', start: 0, duration: 3, inPoint: 0 });
  assert.deepStrictEqual(T.timelineExportPlanComposite(au2), { materialIds: [], segments: [], overlays: [], audios: [], leadGapS: 0 }, '只有音频轨（无底轨视频）→空计划·音频也不收（合成必须先有底面垫底）');
  assert.deepStrictEqual(T.timelineExportPlanComposite(T.createProject(1280, 720)), { materialIds: [], segments: [], overlays: [], audios: [], leadGapS: 0 }, '空项目→空计划');

  // ⑦b 独立音频轨（字幕一键配音/配乐·kind==='audio'）：每条片段→audios{source,s,e,t}·与叠加层共用同一份 materialIds（音频素材排在底轨/叠加层之后）·t 同样按底轨空档映射到成片时间轴（配音对齐它那句字幕的出现时刻）
  let av = T.createProject(1280, 720);
  const avb = T.addTrack(av, 'video'); av = avb.project;
  av = T.addClip(av, avb.trackId, { id: 'v0', materialId: 'base', start: 0, duration: 5, inPoint: 0 });    // 底轨时间线[0,5]→成片[0,5]
  av = T.addClip(av, avb.trackId, { id: 'v1', materialId: 'base', start: 10, duration: 10, inPoint: 0 });  // 底轨时间线[10,20]→成片[5,15]（空档5..10压掉）
  const ava = T.addTrack(av, 'audio'); av = ava.project;
  av = T.addClip(av, ava.trackId, { id: 'a0', materialId: 'voice', start: 12, duration: 3, inPoint: 0 });  // 配音落 B 段内(偏移2)→成片 5+2=7
  const compA = T.timelineExportPlanComposite(av);
  assert.deepStrictEqual(compA.materialIds, ['base', 'voice'], 'materialIds＝底轨 base 先·音频素材 voice 后（共用同一份·audios.source 索引它·导出时其字节按此顺序拼接）');
  assert.deepStrictEqual(compA.segments, [[0, 0, 5], [0, 0, 10]], '底轨两段同素材 base·序号复用0');
  assert.deepStrictEqual(compA.overlays, [], '无叠加层（audios 非空也会让上层走合成路）');
  assert.deepStrictEqual(compA.audios, [{ source: 1, s: 0, e: 3, t: 7 }], '配音轨→audios：source=1(voice)·素材内[0,3]·t=7（落B段内偏移2·按底轨空档映射到成片时间轴·声画对齐它那句字幕）');

  // ⑦c 零时长音频段丢弃（绝不混一段空声）·其素材也不登记
  let az = T.createProject(1280, 720);
  const azb = T.addTrack(az, 'video'); az = azb.project;
  az = T.addClip(az, azb.trackId, { id: 'zv', materialId: 'base', start: 0, duration: 8, inPoint: 0 });
  const aza = T.addTrack(az, 'audio'); az = aza.project;
  az = T.addClip(az, aza.trackId, { id: 'za', materialId: 'voice', start: 1, duration: 0, inPoint: 0 });   // 零时长→丢
  const compAZ = T.timelineExportPlanComposite(az);
  assert.deepStrictEqual(compAZ.audios, [], '零时长配音段丢弃（绝不混一段空声）');
  assert.deepStrictEqual(compAZ.materialIds, ['base'], '零时长音频段丢掉·其素材 voice 不登记');

  // ⑧ DEFAULT_PIP_BOX 是合法归一框（右上角·占画布约三分之一·各轴 0..1）
  assert.ok(T.DEFAULT_PIP_BOX.x >= 0 && T.DEFAULT_PIP_BOX.x <= 1 && T.DEFAULT_PIP_BOX.y >= 0 && T.DEFAULT_PIP_BOX.y <= 1, 'DEFAULT_PIP_BOX x/y 在 0..1');
  assert.ok(T.DEFAULT_PIP_BOX.w > 0 && T.DEFAULT_PIP_BOX.w <= 1 && T.DEFAULT_PIP_BOX.h > 0 && T.DEFAULT_PIP_BOX.h <= 1, 'DEFAULT_PIP_BOX w/h 在 (0,1]');
});

test('录屏创作·画中画合成导出前端接线：api/studio.studioTimelineExportComposite 打 /timeline-export-composite（清单头带 overlays/audios·走同一条 NDJSON 管道）＋ StudioEditor.runExport 有叠加层或独立音频轨才走合成路（都没有则零回归）', () => {
  // Loop 5：把「画中画合成导出」这条链在前端接通——计划纯函数已单测（上一条），这条守「计划→接口→组件」三处真接上：
  //   ① api/studio.ts 有 studioTimelineExportComposite：POST /timeline-export-composite，清单头里带 overlays（叠加层清单）＋ audios（独立音频轨·字幕一键配音/配乐），复用同一条 NDJSON 边导边推。
  //   ② StudioEditor.vue 的 runExport：先算 timelineExportPlanComposite，overlays 或 audios 非空才走合成路 studioTimelineExportComposite(blobs, {..., overlays: comp.overlays, audios: comp.audios})；否则回落多素材/单素材路。
  //   叠加轨的界面入口 + 分层预览已接通（素材面板「画中画」钮 / 画中画落区→appendMaterialAsOverlay 新建叠加轨→activeOverlays 分层预览→合成导出），comp.overlays 有叠加层就真启用；这条守「管道已通、有叠加层就走合成路」，真能画中画。
  //   改前必红：api 尚无 studioTimelineExportComposite、组件 runExport 尚未据 timelineExportPlanComposite 分流时，本条必红。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ① 接口：函数在、打对端点、清单头带 overlays、走同一条 NDJSON 流（与多素材版同构）
  assert.ok(/export\s+async\s+function\s+studioTimelineExportComposite\s*\(/.test(api), 'api/studio 必须导出 studioTimelineExportComposite（画中画合成导出入口）');
  assert.ok(/studioTimelineExportComposite[\s\S]{0,1600}studioBlobJob<[^>]+>\(\s*['"]\/api\/studio\/timeline-export-composite['"]/.test(api), 'studioTimelineExportComposite 必须 POST /api/studio/timeline-export-composite（画中画合成路由·2026-08-25 骨架拆 studioBlobJob 后走它）');
  assert.ok(/studioTimelineExportComposite[\s\S]{0,900}overlays:\s*opts\.overlays/.test(api), '清单头必须带 overlays（叠加层清单·后端 parseOverlays 据此叠画中画·绝不漏）');
  assert.ok(/studioTimelineExportComposite[\s\S]{0,1100}header\.audios\s*=\s*opts\.audios/.test(api), '清单头必须带 audios（独立音频轨清单·字幕一键配音/配乐·后端 parseAudios 据此混进成片音轨·有才带·零回归）');
  assert.ok(/studioTimelineExportComposite[\s\S]{0,1600}studioBlobJob/.test(api) && /async function studioBlobJob[\s\S]{0,2200}readNdjsonStream\(/.test(api), '画中画合成导出必须复用同一条 NDJSON 边导边推管道（status/result/error·studioBlobJob 骨架·与单/多素材版同构）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // ② 组件：导入两个新符号（计划纯函数 + 合成接口），单一可信来源
  assert.ok(/\btimelineExportPlanComposite\b/.test(ed), 'StudioEditor 必须用计划纯函数 timelineExportPlanComposite（底轨/叠加层的单一可信来源·别在组件里另算一套）');
  assert.ok(/\bstudioTimelineExportComposite\b/.test(ed), 'StudioEditor 必须用 studioTimelineExportComposite 真打后端合成导出');
  // ② runExport：先算合成计划→overlays 非空才判 composite→composite 走合成路且把 overlays 交出去
  assert.ok(/runExport[\s\S]{0,600}timelineExportPlanComposite\(\s*project\.value\s*\)/.test(ed), 'runExport 必须先用 timelineExportPlanComposite(project.value) 算出底轨段+叠加层+独立音频轨');
  assert.ok(/const\s+composite\s*=\s*comp\.overlays\.length\s*>\s*0\s*\|\|\s*comp\.audios\.length\s*>\s*0/.test(ed), '必须「有叠加层或有独立音频轨才走合成路」：composite = comp.overlays.length > 0 || comp.audios.length > 0（字幕一键配音会新建独立音频轨·也得走合成路才混得进声；两者都没有才回落多素材/单素材路·零回归）');
  assert.ok(/if\s*\(\s*composite\s*\)[\s\S]{0,1400}studioTimelineExportComposite\(blobs/.test(ed), 'composite 为真必须走 studioTimelineExportComposite(blobs, …)（画中画合成路）');
  assert.ok(/studioTimelineExportComposite\(blobs[\s\S]{0,600}overlays:\s*comp\.overlays/.test(ed), '合成导出必须把 comp.overlays 交给后端（真叠画中画·不是画个假的糊弄）');
  assert.ok(/studioTimelineExportComposite\(blobs[\s\S]{0,900}audios:\s*comp\.audios/.test(ed), '合成导出必须把 comp.audios 交给后端（字幕一键配音/配乐等独立音频轨真混进成片音轨·不是摆个假配音钮糊弄）');
  // 诚实：整片输出效果同样要交给合成路（三路都不漏·预览与成片一致）
  assert.ok(/studioTimelineExportComposite\(blobs[\s\S]{0,900}\boutputEffects,/.test(ed), '画中画合成导出同样要把 outputEffects 交出去（底轨叠完叠加层、成片拼好后套一遍·三路都不漏）');
});

// —— 录屏创作·智能海报「LOGO 独立画中画 + 背景海报烧进成片」前端全链（用户 2026-07-17）——
//   ① logoPipBox 纯函数：给 LOGO 画中画一个好看的初始框（锚右上角·按真实比例定大小·不压扁·所有轴都在合法域内）。
//   ② api/studio：StudioImageResult 带 logo?{b64,mime}（后端海报回的 LOGO 原字节）；合成导出清单头有海报才带 posterSource。
//   ③ StudioEditor.runExport：装框(contain)且设了海报衬底才有 posterUrl → 也据此走合成路 → 海报字节追加到素材之后、下标记为 posterSource 交后端垫进四周留白。
//   ④ makeSmartPoster：海报落成设 setCanvasPoster 衬底 + 后端回了 res.logo 就 addBrandLogoOverlay 把 LOGO 当画中画叠上（用 logoPipBox 定初始框）。
//   改前必红：timeline 尚无 logoPipBox、api 尚无 logo/posterSource、组件尚未据 poster 走合成路 / 尚未叠 LOGO 画中画时本条必红。
test('录屏创作·智能海报 LOGO 独立画中画 + 背景烧进成片：logoPipBox 纯函数锚右上角不压扁 / api 带 logo+posterSource / runExport 装框有海报也走合成路并交 posterSource / makeSmartPoster 设海报衬底 + 叠 LOGO 画中画（用户：LOGO 不烧进背景图·作可移动可缩放画中画）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');

  // ① logoPipBox：宽 LOGO（200×100）叠在横屏（1920×1080）→ 锚右上角、按比例定高、绝不压扁；所有轴都在 resolveOverlayBox 合法域。
  const wide = T.logoPipBox(200, 100, 1920, 1080);
  assert.ok(Math.abs(wide.x - 0.78) < 1e-9 && Math.abs(wide.y - 0.04) < 1e-9, 'LOGO 画中画锚右上角（x=1−margin−w=0.78, y=margin=0.04）·避开竖版主标题区');
  assert.ok(Math.abs(wide.w - 0.18) < 1e-9, 'LOGO 画中画取画布宽约 18%');
  assert.ok(wide.h > 0.04 && wide.h < 0.4, '高按 LOGO 真实比例换算（不压扁·夹在 [0.04,0.4] 内不喧宾夺主）');
  // 探不到比例（0,0）→ 退方形小窗（仍可手动拖），绝不产越界框。
  const sq = T.logoPipBox(0, 0, 1920, 1080);
  assert.ok(Math.abs(sq.w - sq.h) < 1e-9, '探不到 LOGO 比例 → 退方形小窗兜底');
  // 极细高 LOGO 也不越界：高夹到 0.4，且各轴恒在合法域（x/y∈[0,1]、w/h∈[0.02,1]）。
  for (const b of [wide, sq, T.logoPipBox(100, 5000, 1080, 1920)]) {
    assert.ok(b.x >= 0 && b.x <= 1 && b.y >= 0 && b.y <= 1, 'x/y 恒在 [0,1]');
    assert.ok(b.w >= 0.02 && b.w <= 1 && b.h >= 0.02 && b.h <= 1, 'w/h 恒在 [0.02,1]（绝不产越界框）');
  }
  assert.ok(T.logoPipBox(100, 5000, 1080, 1920).h <= 0.4 + 1e-9, '极细高 LOGO 高夹到 0.4（不喧宾夺主）');

  // ② api/studio.ts：StudioImageResult 带 logo?、合成导出清单头带 posterSource。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/interface\s+StudioImageResult[\s\S]{0,300}logo\?\s*:\s*\{\s*b64:\s*string;\s*mime:\s*string\s*\}/.test(api),
    'StudioImageResult 必须带 logo?{b64,mime}（后端海报把品牌 LOGO 原字节回给前端·当画中画叠上）');
  assert.ok(/posterSource\?\s*:\s*number/.test(api), '合成导出参数必须带 posterSource?（智能海报背景下标·后端垫进四周留白）');
  assert.ok(/if\s*\(\s*typeof\s+opts\.posterSource\s*===\s*['"]number['"]\s*\)\s*header\.posterSource\s*=\s*opts\.posterSource/.test(api),
    '清单头必须在 posterSource 为数值时才带（后端 parsePosterSource 清洗后透给引擎·缺则不带·零回归·无海报）');

  // ③ StudioEditor.runExport：装框 contain + 设了海报 → posterUrl → 也走合成路 → 海报字节追加到素材之后、下标记 posterSource 交后端。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/const\s+posterUrl\s*=\s*canvasFit\.value\s*===\s*['"]contain['"]\s*&&\s*project\.value\.canvas\.poster/.test(ed),
    'runExport 必须只在装框(contain)且设了海报衬底时才取 posterUrl（与引擎只在 contain 才把海报垫进黑边同口径·fill/cover 铺满无留白不垫）');
  assert.ok(/const\s+composite\s*=\s*comp\.overlays\.length\s*>\s*0\s*\|\|\s*comp\.audios\.length\s*>\s*0\s*\|\|\s*!!posterUrl/.test(ed),
    '有海报衬底也要走合成路：composite = …overlays… || …audios… || !!posterUrl（没叠加层没配音、只设了海报也得走合成路才垫得进背景·否则海报白设了）');
  assert.ok(/posterSource\s*=\s*blobs\.length[\s\S]{0,80}blobs\.push\(pblob\)/.test(ed),
    '海报字节必须追加到所有素材字节之后、下标＝当时 blobs.length（排在素材之后·与后端 parsePosterSource 认的源序号对齐）');
  assert.ok(/studioTimelineExportComposite\(blobs[\s\S]{0,900}\bposterSource,/.test(ed),
    '合成导出必须把 posterSource 交给后端（真把海报垫进四周留白·不是设了不用）');
  assert.ok(/if\s*\(\s*posterUrl\s*\)\s*\{[\s\S]{0,300}catch\s*\{/.test(ed),
    '海报字节读不到必须 try/catch 跳过（成片照出·四周留白回黑边·绝不因背景图失败而整条导出失败）');

  // ④ makeSmartPoster：设海报衬底 + 后端回了 LOGO 就叠成画中画（一次提交·一步撤销）。
  assert.ok(/setCanvasPoster\(project\.value,\s*url\)/.test(ed), 'makeSmartPoster 必须 setCanvasPoster 把生成的海报当画布衬底（导出时垫进留白）');
  assert.ok(/if\s*\(\s*res\.logo\?\.b64\s*\)[\s\S]{0,160}addBrandLogoOverlay\(res\.logo\.b64/.test(ed),
    'makeSmartPoster 必须在后端回了 res.logo 时 addBrandLogoOverlay 把 LOGO 当画中画叠上（LOGO 不烧进背景图·作可移动可缩放画中画·用户明令）');
  // 窗口放宽到 800/1400：去黑底（keyOutLogoBlackBackground·用户 2026-07-17 智能海报 LOGO 透明背景）这步正落在函数开头与 logoPipBox/addClip 之间，属正当新增；仍限在函数体内、绝不误配到别处。
  assert.ok(/function\s+addBrandLogoOverlay[\s\S]{0,800}logoPipBox\(/.test(ed), 'addBrandLogoOverlay 必须用 logoPipBox 定 LOGO 画中画初始框（锚右上角·按真实比例不压扁）');
  assert.ok(/function\s+addBrandLogoOverlay[\s\S]{0,1400}addClip\([\s\S]{0,140}box\b/.test(ed), 'addBrandLogoOverlay 必须把 LOGO 作带 box 的叠加片段落到新视频轨（＝画中画·可拖动可缩放）');
});

// —— 录屏创作·画中画（视频/图片）默认按素材原始比例定形，缺省绝不擅自变形；用户改了框才按其意愿拉伸铺满（用户 2026-07-17 定缺省不变形 → 2026-07-18 定填满框）——
//   用户 2026-07-17：画中画的视频/图片缺省就该是「素材本身的宽高比」，用户没手动改比例时系统不得擅自改比例致画面变形（拉伸/压扁）。
//   用户 2026-07-18：画面要「等比例拉伸填满框」，别一直保持原尺寸比例留黑边——用户把框拖成别的比例，就该按那比例铺满整只框。
//   两条看似矛盾、其实一条链：真正「绝不变形」的保证是 pipDefaultBox（缺省框比例＝素材比例），不是 object-fit——
//     老 bug＝缺省框 DEFAULT_PIP_BOX 近正方（0.32×0.32·换算像素非方）配 fill → 非方素材被拉扁；根治是 pipDefaultBox 把缺省框定成素材比例，
//     这样「填满框（fill）」在缺省框上恰好＝不变形（框比例＝素材比例·填满即等比），既满足 07-17 不变形、又满足 07-18 填满；只有用户主动把框拖成别的比例才按其意愿拉伸铺满、不再留黑边。
//   落地两手：① pipDefaultBox 纯函数把素材真实像素比例装进「不超画布 40%」的框——框比例＝素材比例；
//            ② 预览 objectFit:fill + 导出没裁分支 scale=框宽:框高（引擎侧 test_screencut 另有门禁）——两端同口径「填满框」，所见即所得；裁过的图走 crop→decrease 另一路（居中 letterbox·维持在线裁剪逐像素·不在本条）。
//   改前必红：timeline 尚无 pipDefaultBox、或 StudioEditor 三处画中画落点未用它 / 预览未 objectFit:fill 时本条必红。
test('录屏创作·画中画默认框按素材原始比例定形·缺省绝不压扁·填满框不留黑边（用户 2026-07-17 缺省不变形 + 2026-07-18 等比拉伸填满框）：pipDefaultBox 框比例＝素材比例·不超画布四成·探不到比例退方形兜底·各轴恒在合法域；三处画中画落点 + 预览 objectFit:fill 全接上', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');

  // ① 框的像素宽高比 === 素材像素宽高比——这就是「绝不变形」的充要条件（等比装进这框恰好铺满·不拉伸也不留边）。
  //    数学恒等：box.w=matW*scale/canvasW、box.h=matH*scale/canvasH ⇒ (box.w*cw)/(box.h*ch)=matW/matH。任意合法素材都成立。
  const cases = [
    { mw: 200, mh: 100, cw: 1920, ch: 1080 },   // 2:1 横条（受宽限）
    { mw: 100, mh: 200, cw: 1920, ch: 1080 },   // 1:2 竖条（受高限）
    { mw: 100, mh: 100, cw: 1920, ch: 1080 },   // 正方素材落横屏
    { mw: 1920, mh: 1080, cw: 1080, ch: 1920 }, // 16:9 素材落竖屏画布
    { mw: 1242, mh: 837, cw: 1280, ch: 720 },   // 任意怪比例
  ];
  for (const c of cases) {
    const b = T.pipDefaultBox(c.mw, c.mh, c.cw, c.ch);
    const boxAspect = (b.w * c.cw) / (b.h * c.ch);
    assert.ok(Math.abs(boxAspect - c.mw / c.mh) < 1e-6, `框像素宽高比必须＝素材宽高比（绝不压扁变形）：素材 ${c.mw}×${c.mh} 落画布 ${c.cw}×${c.ch}`);
    assert.ok(b.w <= 0.4 + 1e-9 && b.h <= 0.4 + 1e-9, '缺省画中画不超画布四成（小窗·不喧宾夺主）');
    assert.ok(b.x >= 0 && b.x <= 1 && b.y >= 0 && b.y <= 1, 'x/y 恒在 [0,1]（绝不产越界框）');
    assert.ok(b.w >= 0.02 && b.w <= 1 && b.h >= 0.02 && b.h <= 1, 'w/h 恒在 [0.02,1]');
  }

  // ② 探不到素材比例（尺寸 0 或画布非法）→ 退老的方形小窗 DEFAULT_PIP_BOX（仍可手动拖·且等比装框会把它装成信箱式不拉伸）。
  assert.deepStrictEqual(T.pipDefaultBox(0, 0, 1920, 1080), T.DEFAULT_PIP_BOX, '探不到素材比例（0×0）→ 退方形小窗兜底');
  assert.deepStrictEqual(T.pipDefaultBox(200, 100, 0, 0), T.DEFAULT_PIP_BOX, '画布非法 → 退方形小窗兜底');

  // ③ 锚右上角（与 logoPipBox 同口径·避开左侧主画面）；2:1 横条受宽限→宽占四成、y=margin。
  const wideBar = T.pipDefaultBox(200, 100, 1920, 1080);
  assert.ok(Math.abs(wideBar.y - 0.04) < 1e-9, '缺省框锚右上角 y=margin=0.04');
  assert.ok(Math.abs(wideBar.w - 0.4) < 1e-9, '2:1 横条受宽限 → 宽占画布四成');

  // ④ 接线（StudioEditor.vue）：三处画中画落点（拖素材上叠加轨 / 摄像头画中画 / 字幕一键配图静态图）都用 pipDefaultBox 定按素材比例的初始框；预览按 objectFit:fill 填满框（缺省框＝素材比例故填满即不变形·用户 2026-07-18）。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s*\{[\s\S]*?\bpipDefaultBox\b[\s\S]*?\}\s*from\s*['"]\.\.\/utils\/timeline['"]/.test(ed),
    'StudioEditor 必须从 timeline 引 pipDefaultBox（缺省画中画框的单一可信来源·别在组件里另算一套）');
  const pipUses = (ed.match(/pipDefaultBox\(/g) || []).length;
  assert.ok(pipUses >= 3, `画中画三处落点（拖素材/摄像头/字幕配图）都要用 pipDefaultBox 定按素材比例初始框（现见 ${pipUses} 处·至少 3）`);
  assert.ok(/objectFit:\s*['"]fill['"]/.test(ed),
    '分层预览的画中画内容必须 objectFit:fill（填满整只框·与导出没裁分支 scale=框宽:框高 同口径·所见即所得；缺省框＝素材比例故填满即不变形·用户 2026-07-18）');
  assert.ok(/\.se-preview-overlay\s*\{[^}]*object-fit:\s*fill/.test(ed),
    '画中画叠加层 CSS 必须 object-fit:fill（填满框·用户 2026-07-18；裁过的图走 .se-preview-overlay-crop 另一路·居中 letterbox·不受本条约束）');
});

test('录屏创作·字幕一键配图 [块C·C3]：静态图源标注纯函数 imageSourcesOf（据素材库 kind==="image" 标出图源下标·视频/音频不标·查无跳过）＋前端接线（api.studioIllustrate 打 /illustrate·合成导出清单头带 imageSources·runExport 交出去）', async () => {
  // 块C：字幕一句话 → 生成配图 → 落叠加视频轨 → 导出真带这张图当画中画。这条守 C3「前端 api + 导出计划标记图片源」：
  //   ① 纯函数 imageSourcesOf(materialIds, materials)：导出计划只认 project（不含素材库·不知每条素材是视频还是图），
  //      故单开这个纯函数据素材库 kind 标出「哪些源下标是静态图」——它们交后端后被 -loop 1 -t 循环成定长视频流当画中画叠上（图无时长·必须显式告知是图）。
  //   ② 接线：api.studioIllustrate 打 /api/studio/illustrate；studioTimelineExportComposite 清单头有配图才带 imageSources；runExport 用 imageSourcesOf 算好交出去。
  //   改前必红：timeline.ts 尚无 imageSourcesOf、api 尚无 studioIllustrate/imageSources 透传、组件 runExport 尚未交 imageSources 时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');
  const mats = [
    { id: 'v1', name: '底轨视频', kind: 'video' as const, url: '/api/x/v1' },
    { id: 'p1', name: '配图1', kind: 'image' as const, url: '/api/x/p1' },
    { id: 'a1', name: '配音1', kind: 'audio' as const, url: '/api/x/a1' },
    { id: 'p2', name: '配图2', kind: 'image' as const, url: '/api/x/p2' },
  ];
  // materialIds 顺序即导出 blobs 顺序：下标 1、3 是图 → [1,3]
  assert.deepStrictEqual(T.imageSourcesOf(['v1', 'p1', 'a1', 'p2'], mats), [1, 3], '据 kind==="image" 标出图源下标（视频/音频不标·顺序即 blobs 顺序）');
  assert.deepStrictEqual(T.imageSourcesOf(['v1', 'a1'], mats), [], '全是视频/音频→[]（零回归·全按视频处理）');
  assert.deepStrictEqual(T.imageSourcesOf(['p1'], mats), [0], '首个就是图→[0]');
  assert.deepStrictEqual(T.imageSourcesOf(['zzz', 'p1'], mats), [1], '查无对应素材的 id 跳过（宁可不标·绝不误标）·真图仍标');
  assert.deepStrictEqual(T.imageSourcesOf(['v1', 'p1'], []), [], '空素材库→[]（拿不到 kind·全按视频·零回归）');
  assert.deepStrictEqual(T.imageSourcesOf([], mats), [], '没有素材→[]');

  // ③ 前端接线：api + 组件源断言
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+function\s+studioIllustrate\s*\(/.test(api), 'api/studio 必须导出 studioIllustrate（字幕一键配图入口）');
  assert.ok(/studioIllustrate[\s\S]{0,400}apiPost[\s\S]{0,120}['"]\/api\/studio\/illustrate['"]/.test(api), 'studioIllustrate 必须 POST /api/studio/illustrate（复用生图模型·没配后端如实 400）');
  assert.ok(/studioTimelineExportComposite[\s\S]{0,1300}header\.imageSources\s*=\s*opts\.imageSources/.test(api), '合成导出清单头必须带 imageSources（字幕配图落成的静态图源·后端 parseImageSources 清洗后透给引擎·有才带·零回归）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/\bimageSourcesOf\b/.test(ed), 'StudioEditor 必须用纯函数 imageSourcesOf 标图源（单一可信来源·别在组件里另判 kind）');
  assert.ok(/imageSourcesOf\(\s*comp\.materialIds\s*,\s*materials\.value\s*\)/.test(ed), 'runExport 必须 imageSourcesOf(comp.materialIds, materials.value)（顺序与 blobs 一一对应）');
  assert.ok(/studioTimelineExportComposite\(blobs[\s\S]{0,1200}imageSources:\s*imageSources/.test(ed), '合成导出必须把算好的 imageSources 交给后端（真把配图当画中画叠上·不是标了不用）');
});

test('录屏创作·字幕一键配图 [块C·C4]：剪辑器「🖼 为这句配图」按钮 + illustrateSelected 落新叠加视频轨（避开底轨·对齐字幕时刻/时长·没配模型如实回执）+ 预览按 kind 分 <img>/<video> 渲染静态图叠加', async () => {
  // 块C·C4 守「前端 UI + 预览」这段人机面：选中一句字幕 →「🖼 为这句配图」→ 复用生图模型出图 → 作画中画落一条**新**叠加视频轨（绝不占底轨）→ 预览用 <img> 静态叠出来（所见即所得）。
  //   净是组件源断言（这条链要真机点按才跑得到，纯函数已在 C3 那条守）：
  //   ① 字幕轨专属按钮「🖼 为这句配图」@click=illustrateSelected（与「配音」同一排字幕工具·只字幕轨显）；正在生图/这句没字时禁用（防重复点·防空图）。
  //   ② illustrateSelected：调 api.studioIllustrate；没主画面垫底如实拦（画中画得叠在主画面上）；出图后 addTrack(p,'video') 落**新**叠加轨（避开底轨）+ addClip 起点=字幕 start·时长=字幕 duration·缺省画中画框 DEFAULT_PIP_BOX；catch 把后端人话原因显给用户（诚实·绝不假装出图）。
  //   ③ 预览：activeOverlays 每帧带 kind；模板 <video v-if=ov.kind==='video'> 否则 <img>（静态图无「时长」不走帧同步·这张 <img> 就是导出叠进画面的那张·所见即所得）。
  //   改前必红：组件尚无按钮/illustrateSelected/kind 分支时本条必红。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 字幕轨专属「为这句配图」按钮 + 防重/防空禁用
  assert.ok(/为这句配图/.test(ed), '剪辑器必须有「为这句配图」按钮（字幕一句话一键生成配图·用户big需求 4）');
  assert.ok(/@click="illustrateSelected"/.test(ed), '「为这句配图」按钮必须点触 illustrateSelected');
  assert.ok(/selectedTrackKind\s*===\s*'text'[\s\S]{0,600}为这句配图/.test(ed), '「为这句配图」只在字幕轨（selectedTrackKind==="text"）显示（配图针对字幕这句话·别在视频/音频轨冒出来）');
  assert.ok(/illustrateBusy\s*!==\s*''[\s\S]{0,120}selectedClip\.text[\s\S]{0,80}\.trim\(\)/.test(ed), '正在生图 或 这句字幕没文字 时按钮禁用（防重复点·防给空文字生图）');

  // ② illustrateSelected：调 studioIllustrate + 没底轨如实拦 + 落新叠加视频轨(避开底轨) + 对齐字幕 start/时长 + catch 显人话
  assert.ok(/async\s+function\s+illustrateSelected\s*\(/.test(ed), '必须有 illustrateSelected 函数');
  assert.ok(/illustrateSelected[\s\S]{0,1100}studioIllustrate\(/.test(ed), 'illustrateSelected 必须调 studioIllustrate（复用生图模型·没配后端如实 400·这里 catch 显人话）');
  assert.ok(/illustrateSelected[\s\S]{0,700}tracks\.find\(\([^)]*\)\s*=>\s*[^)]*\.kind\s*===\s*'video'\)[\s\S]{0,200}clips\.length\s*===\s*0/.test(ed), 'illustrateSelected 必须先查有没有主画面垫底（没有底轨画面时如实拦·画中画得叠在主画面上·绝不产叠在虚空的图）');
  assert.ok(/illustrateSelected[\s\S]{0,2000}addTrack\(p,\s*'video'\)[\s\S]{0,600}addClip\(/.test(ed), 'illustrateSelected 必须 addTrack(p,"video") 落**新**叠加视频轨再 addClip（避开底轨·与 appendMaterialAsOverlay 同一条画中画路·中间隔着按素材比例定框 pipDefaultBox 的一步·仍是相邻语句）');
  assert.ok(/illustrateSelected[\s\S]{0,2600}start:\s*clip\.start[\s\S]{0,200}duration:\s*dur/.test(ed), '配图片段起点=这句字幕 start、时长=这句字幕时长（对齐字幕出现时刻·同起同没·所见即所得）');
  assert.ok(/illustrateSelected[\s\S]{0,2700}box\s*=\s*pipDefaultBox\(m\.width/.test(ed), '配图作画中画落缺省小窗——按配图原始像素比例定形 pipDefaultBox（绝不把图压扁变形·用户 2026-07-17）·可在预览里拖动改位/拖四角铺满·REQ 4e');
  assert.ok(/illustrateSelected[\s\S]{0,2800}catch[\s\S]{0,200}illustrateNote\.value\s*=\s*\(e as Error\)/.test(ed), 'illustrateSelected catch 必须把后端人话原因显给用户（诚实·没配生图模型/失败原样上浮·绝不假装出图）');

  // ③ 预览按 kind 分 <img>/<video>：activeOverlays 带 kind·模板 <video v-if=ov.kind==='video'> 否则 <img>
  assert.ok(/const kind = \(findMaterialById\(materials\.value,\s*f\.clip\.materialId\)\?\.kind\s*===\s*'image'\s*\?\s*'image'\s*:\s*'video'\)/.test(ed), 'activeOverlays 每帧必须据素材库 kind 标出这块叠加是 image 还是 video（静态图走 <img>·视频走 <video>）');
  assert.ok(/return\s*\{[\s\S]{0,120}kind:\s*o\.kind[\s\S]{0,220}\}/.test(ed), 'activeOverlays 返回对象必须把 kind 带出去给模板分支用');
  assert.ok(/<video\b[\s\S]{0,80}v-if="ov\.kind === 'video'"/.test(ed), '预览叠加层：视频用 <video v-if="ov.kind===\'video\'">（跟播放头取帧·放原声）');
  assert.ok(/<img\b[\s\S]{0,120}v-else[\s\S]{0,200}se-preview-overlay/.test(ed), '预览叠加层：静态图用 <img v-else>（无声无需帧同步·这张就是导出叠进画面的那张·所见即所得）');
});

test('录屏创作·图生视频 [块C·C5]：后端 /api/studio/image-to-video（图+来源字幕→当前生效视频模型 resolveVideoGen·带全面参数·没配如实 400·回视频 b64）+ 引擎子命令接线 + api 前端入口 + Clip.sourceText 字段', async () => {
  // 用户 2026-07-16：选中轨道上的图片一键图生视频；图生视频时除了把图给视频大模型，也同步把「一键配图对应的字幕文字」给它。
  //   引擎纯算法已在 test_studio/test_studio_cli 10 条门禁守（含图+字幕都给、轮询预算、全面参数透传、失败人话、缺料 error）；真跑 401/400 由隔离启动守。本条守后端+接线：
  //   ① routes.ts：POST /image-to-video 复用 resolveVideoGen（当前生效视频模型+用户全面参数·与网页对话同一处·绝不写死）；没配视频模型如实 400 NO_VIDEO_MODEL；
  //      spawn 'studio-image-to-video' 把 imageB64/imageMime/text(来源字幕)/userParams/seconds 交下去；10 分钟铡刀(600000·严格>引擎 480s)；回 {video:{b64,mime,seconds}}。
  //   ② engine-run.ts：runEngineStudio 子命令联合类型含 'studio-image-to-video'。③ api/studio.ts：studioImageToVideo 打 /api/studio/image-to-video（带 imageB64/imageMime/text）。
  //   ④ timeline.ts：Clip 有 sourceText?（配图记住来源字幕·供图生视频带上·向后兼容旧工程）。改前必红：路由/子命令/入口/字段任一缺失本条必红。
  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/r\.post\(\s*['"]\/image-to-video['"]/.test(routes), '后端必须有 POST /image-to-video 路由（字幕配图一键图生视频）');
  assert.ok(/image-to-video[\s\S]{0,600}resolveVideoGen\(\s*modelStore\s*,\s*a\.workspaceKey\s*\)/.test(routes), '图生视频必须走 resolveVideoGen（当前生效视频模型+用户全面参数·与网页对话同一处·绝不写死）');
  assert.ok(/image-to-video[\s\S]{0,700}status\(400\)[\s\S]{0,120}NO_VIDEO_MODEL/.test(routes), '没配视频模型必须如实 400 NO_VIDEO_MODEL（绝不 spawn·绝不假装出片）');
  assert.ok(/runEngineStudio\(\s*['"]studio-image-to-video['"]/.test(routes), '必须 spawn 引擎 studio-image-to-video 子命令');
  assert.ok(/studio-image-to-video[\s\S]{0,400}imageB64[\s\S]{0,200}text:\s*body\.text/.test(routes), '必须把配图字节 imageB64 和「来源字幕 text」一并交给引擎（用户明令：图+字幕都给视频大模型）');
  assert.ok(/studio-image-to-video[\s\S]{0,400}userParams:\s*vid\.userParams/.test(routes), '必须透传视频模型的全面参数 userParams（分辨率/比例/时长等·与网页对话同口径）');
  assert.ok(/studio-image-to-video[\s\S]{0,600}timeoutMs:\s*600000/.test(routes), '后端铡刀 10 分钟(600000)·严格 > 引擎 480s 轮询预算（串接管道下游上限≥上游·防拦腰砍）');
  assert.ok(/image-to-video[\s\S]{0,900}video:\s*\{\s*b64:\s*data\.b64/.test(routes), '出片后回 {video:{b64,mime,seconds}}（前端做成一次性 blob 素材·与配图/配音同一条诚实线）');

  const er = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/subcmd:[\s\S]{0,500}'studio-image-to-video'/.test(er), 'runEngineStudio 子命令联合类型必须含 studio-image-to-video（否则 TS 拦住调用）');

  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+function\s+studioImageToVideo\s*\(/.test(api), 'api/studio 必须导出 studioImageToVideo（图生视频入口）');
  assert.ok(/studioImageToVideo[\s\S]{0,400}apiPost[\s\S]{0,160}['"]\/api\/studio\/image-to-video['"]/.test(api), 'studioImageToVideo 必须 POST /api/studio/image-to-video');
  assert.ok(/studioImageToVideo[\s\S]{0,300}imageB64[\s\S]{0,120}imageMime[\s\S]{0,120}text/.test(api), 'studioImageToVideo 必须把 imageB64/imageMime/text(来源字幕) 交给后端');

  const tl = fs.readFileSync(new URL('../../frontend/src/utils/timeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/sourceText\?:\s*string/.test(tl), 'Clip 必须有 sourceText?（配图/图生视频记住来源字幕·向后兼容旧工程）');
});

test('录屏创作·图生视频 [块C·C6]：剪辑器右键菜单（字幕→一键配音/一键配图·图片→一键图生视频）+ 属性面板「🎬 一键图生视频」+ imageToVideoSelected 落新叠加视频轨（摆配图原位·带来源字幕）+ 配图记住来源字幕', async () => {
  // 用户 2026-07-16：选中轨道字幕右击→一键配音/一键配图；选中或右击轨道图片→一键图生视频；图生视频时把图+配图对应字幕都给视频大模型。
  //   净是组件源断言（这链要真机点按才跑得到·后端/引擎已各自门禁）：
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 配图记住来源字幕：illustrateSelected 的 addClip 带 sourceText: text
  assert.ok(/illustrateSelected[\s\S]{0,2400}addClip\([\s\S]{0,240}sourceText:\s*text/.test(ed), '一键配图落片段必须记住来源字幕 sourceText: text（之后图生视频把这句字幕一并交给视频大模型·用户明令）');

  // ② 图生视频函数：调 studioImageToVideo·读 clip.sourceText·落新叠加视频轨(摆配图原位 resolveOverlayBox)·catch 显人话
  assert.ok(/async\s+function\s+imageToVideoSelected\s*\(/.test(ed), '必须有 imageToVideoSelected 函数');
  assert.ok(/imageToVideoSelected[\s\S]{0,1000}studioImageToVideo\(/.test(ed), 'imageToVideoSelected 必须调 studioImageToVideo（没配视频模型后端如实 400·这里 catch 显人话）');
  assert.ok(/imageToVideoSelected[\s\S]{0,1000}clip\.sourceText/.test(ed), 'imageToVideoSelected 必须读 clip.sourceText 把来源字幕一并交给视频大模型（图+字幕都给·用户明令）');
  assert.ok(/imageToVideoSelected[\s\S]{0,2600}addTrack\(p,\s*'video'\)[\s\S]{0,300}addClip\(/.test(ed), 'imageToVideoSelected 必须 addTrack(p,"video") 落**新**叠加视频轨（避开底轨·非破坏·原配图仍在）');
  assert.ok(/imageToVideoSelected[\s\S]{0,2800}box:\s*\{\s*\.\.\.resolveOverlayBox\(clip\)\s*\}/.test(ed), '图生视频落片段必须摆在这张配图原来的位置（同一叠加框 resolveOverlayBox·画面不跳位）');
  assert.ok(/imageToVideoSelected[\s\S]{0,3200}catch[\s\S]{0,220}i2vNote\.value\s*=\s*\(e as Error\)/.test(ed), 'imageToVideoSelected catch 必须把后端人话原因显给用户（诚实·没配视频模型/失败原样上浮·绝不假装出片）');

  // ③ 属性面板「🎬 一键图生视频」·只在选中图片(selectedIsImage)时显·正在生成禁用
  assert.ok(/一键图生视频/.test(ed), '剪辑器必须有「一键图生视频」入口');
  assert.ok(/@click="imageToVideoSelected"/.test(ed), '「一键图生视频」按钮必须点触 imageToVideoSelected');
  assert.ok(/const\s+selectedIsImage\s*=\s*computed/.test(ed), '必须有 selectedIsImage 计算属性（据素材 kind==="image" 判·只图片片段显图生视频）');
  assert.ok(/v-if="selectedIsImage"[\s\S]{0,600}imageToVideoSelected/.test(ed), '「图生视频」这一节只在选中图片(selectedIsImage)时显（字幕/视频/音频片段不冒出来）');

  // ④ 右键菜单：字幕(clipMenuIsText)→一键配音/一键配图；图片(clipMenuIsImage)→一键图生视频；clipMenuAct 分派这三个动作到各自现成函数
  assert.ok(/const\s+clipMenuIsImage\s*=\s*computed/.test(ed), '必须有 clipMenuIsImage 计算属性（据菜单目标片段素材 kind 判·决定右键是否显图生视频）');
  assert.ok(/clipMenuIsText[\s\S]{0,320}clipMenuAct\('voiceover'\)/.test(ed), '一键配音只在右键字幕片段(clipMenuIsText)时显（clipMenuAct("voiceover")）');
  assert.ok(/clipMenuIsText[\s\S]{0,600}clipMenuAct\('illustrate'\)/.test(ed), '一键配图只在右键字幕片段(clipMenuIsText)时显（clipMenuAct("illustrate")）');
  assert.ok(/clipMenuIsImage[\s\S]{0,320}clipMenuAct\('imageToVideo'\)/.test(ed), '一键图生视频只在右键图片片段(clipMenuIsImage)时显（clipMenuAct("imageToVideo")）');
  assert.ok(/case\s+'voiceover':\s*void\s+voiceoverSelected\(\)/.test(ed), 'clipMenuAct 必须把 voiceover 分派到 voiceoverSelected（复用属性面板同一动作·不另造）');
  assert.ok(/case\s+'illustrate':\s*void\s+illustrateSelected\(\)/.test(ed), 'clipMenuAct 必须把 illustrate 分派到 illustrateSelected（复用属性面板同一动作·不另造）');
  assert.ok(/case\s+'imageToVideo':\s*void\s+imageToVideoSelected\(\)/.test(ed), 'clipMenuAct 必须把 imageToVideo 分派到 imageToVideoSelected（复用属性面板同一动作·不另造）');
});

test('录屏创作·配图/图生视频画面比例 [块C·C7]：一键配图 / 图生视频共用一处「画面比例」选择（跟随画布默认零回归 + 16:9/9:16/1:1 + 自定义任意宽:高）·端到端 前端选择器→api→后端路由→引擎（用户 2026-07-18）', async () => {
  // 用户 2026-07-18：配图/图生视频按钮后加自定义尺寸比例（1:1 / 9:16 / 16:9 / 自定义?:?）。
  //   引擎纯算法（parse_aspect / size_for_aspect 逐字节零回归 + _studio_aspect_free / _studio_video_ratio）已由 python 门禁 test_studio / test_studio_cli 守。
  //   本条守「前端选择器 → api 透传 → 后端路由透传」整条接线：默认「跟随画布」＝空串＝走各自旧默认（配图跟画布朝向、图生视频自适应跟原图）·逐字节零回归。
  //   改前必红：选择器/状态/接线/后端 aspect 透传任一缺失本条必红。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // ① 选择器 UI：一处即可——配图属文字片段、图生视频属图片片段，永不同时可选，故 v-if 覆盖两者、绝不重复两套（DRY）。
  assert.ok(/se-field-aspect/.test(ed), '剪辑器必须有「画面比例」选择器（se-field-aspect）');
  assert.ok(/v-if="selectedTrackKind === 'text' \|\| selectedIsImage"[\s\S]{0,240}画面比例/.test(ed), '「画面比例」选择器须在选中字幕(配图)或图片(图生视频)时都显——一处共用、不重复两套（用户极简·DRY）');
  assert.ok(/v-for="a in ASPECT_PRESETS"[\s\S]{0,160}@click="pickGenAspect\(a\.v\)"/.test(ed), '预设比例一排小按钮 v-for ASPECT_PRESETS·点一下即选（pickGenAspect(a.v)·选中图片时连带把框重定形）');
  assert.ok(/@click="pickGenAspect\('custom'\)"/.test(ed), '必须有「自定义」按钮切到自定义宽:高');
  assert.ok(/genAspectSel === 'custom'[\s\S]{0,400}clampAspectPart[\s\S]{0,500}clampAspectPart/.test(ed), '选「自定义」时现「宽:高」两格·各经 clampAspectPart 夹成 1–999 正整数（防空/防0/防超大）');
  assert.ok(/\.se-aspect-btn/.test(ed), '「画面比例」小按钮必须有配套样式 .se-aspect-btn（与「变速」同一套紫高亮·不裸奔）');

  // ② 状态 + 纯逻辑：默认 'auto'＝跟随画布（零回归）；ASPECT_PRESETS 含 1:1；explicitAspect() 对 auto 回空串（走各自旧默认）
  assert.ok(/const genAspectSel = ref<GenAspectSel>\('auto'\)/.test(ed), '画面比例默认「跟随画布」(auto)——不勾选即与旧行为逐字节一致（零回归·用户偏好能默认别手填）');
  assert.ok(/const ASPECT_PRESETS[\s\S]{0,400}'1:1'/.test(ed), 'ASPECT_PRESETS 必须含方形 1:1（用户明列 1:1/9:16/16:9）');
  assert.ok(/function explicitAspect\(\)[\s\S]{0,300}=== 'auto'[\s\S]{0,60}return ''/.test(ed), 'explicitAspect() 对「跟随画布」必须回空串——空串＝走各自默认（配图跟画布、图生视频跟原图·零回归的关键）');
  assert.ok(/function clampAspectPart\(/.test(ed), '必须有 clampAspectPart（自定义宽/高比夹到 1–999 正整数）');

  // ③ 配图接线：显式选了按它、没选（auto→空串）退回「按画布横竖」——与旧那行逐字节一致（零回归）
  assert.ok(/illustrateSelected[\s\S]{0,1100}const aspect = explicitAspect\(\) \|\| \(project\.value\.canvas\.width >= project\.value\.canvas\.height \? '16:9' : '9:16'\)/.test(ed), '一键配图：显式选了用它·选「跟随画布」退回按画布横竖（‖ 右侧与旧代码逐字节一致·零回归）');

  // ④ 图生视频接线：显式选了把比例交出去、没选就不传＝自适应跟原图（逐字节零回归）
  assert.ok(/imageToVideoSelected[\s\S]{0,1500}const aspect = explicitAspect\(\);/.test(ed), '图生视频：先取 explicitAspect()');
  assert.ok(/studioImageToVideo\(b64, mime, caption, aspect \? \{ aspect \} : undefined\)/.test(ed), '图生视频：选了比例才把 { aspect } 交给后端·没选传 undefined＝自适应跟原图（旧行为逐字节一致）');

  // ⑤ api 层：两个入口都把 aspect 透传到后端（配图早有·图生视频本轮新增）
  assert.ok(/export type StudioAspectFree = string/.test(api), 'api 必须有自由比例类型 StudioAspectFree（配图/图生视频放开到任意 W:H·引擎兜底非法值）');
  assert.ok(/studioIllustrate[\s\S]{0,220}aspect\?:\s*StudioAspectFree/.test(api), 'studioIllustrate 的 aspect 放开到 StudioAspectFree（可 1:1/自定义·不再只两档）');
  assert.ok(/studioImageToVideo[\s\S]{0,260}opts\?:\s*\{[^}]*aspect\?:\s*StudioAspectFree/.test(api), 'studioImageToVideo 入参 opts 必须新增 aspect?（把用户选的比例交给后端）');
  assert.ok(/studioImageToVideo[\s\S]{0,600}\.\.\.\(opts\?\.aspect\s*\?\s*\{\s*aspect:\s*opts\.aspect\s*\}/.test(api), 'studioImageToVideo 请求体必须条件带上 aspect（没选不带·零回归）');

  // ⑥ 后端路由：两条路由都把 body.aspect 透传给引擎（配图早有·图生视频本轮新增）
  assert.ok(/runEngineStudio\(\s*['"]studio-illustrate['"][\s\S]{0,320}aspect:\s*body\.aspect/.test(routes), '/illustrate 路由把 body.aspect 透传给引擎（配图比例·早有）');
  assert.ok(/runEngineStudio\(\s*['"]studio-image-to-video['"][\s\S]{0,500}aspect:\s*body\.aspect/.test(routes), '/image-to-video 路由必须把 body.aspect 透传给引擎（图生视频比例·本轮新增·转 --ratio/平台 ratio）');
});

test('录屏创作·画中画分层预览纯函数 overlayFramesAt + 剪辑器分层渲染接线（所见即所得·多轨叠加·用户 2026-07-16「叠加/画中画」）：叠加层活跃帧按框叠在底轨预览之上·跟随播放头取帧·填满框对齐引擎（objectFit:fill·缺省框＝素材比例故填满即不变形·用户 2026-07-18）', async () => {
  // Loop 6a：把「画中画」在预览里真画出来的地基——底轨走主预览 <video>，每条叠加轨此刻活跃的片段各作一块 PiP 小窗叠在其上（所见即所得）。
  //   ① 纯函数 overlayFramesAt(project, t)：返回所有叠加层（第2、3…条视频轨）在编辑时刻 t 活跃的帧 {clip, trackIndex, sourceTime, box}；
  //      底轨（第一条视频轨）不在内（它走 sourceTimeAt 主预览）；轨序自下而上（末轨在数组末＝画最顶·与导出/引擎「后叠者在上」一致）；区间左闭右开。
  //   ② 剪辑器接线：activeOverlays 计算属性据它解析地址+把归一框换算成绝对定位样式（objectFit:'fill' 填满整只框·与引擎没裁分支 scale=框宽:框高 逐像素对齐·用户 2026-07-18 等比拉伸填满框；缺省框＝素材比例故填满即不变形·裁过的图另走裁剪层 decrease 居中）；
  //      叠加 <video> v-for 叠在底轨之上、字幕之下·预览里放它自己的原声（:muted="previewMuted || ov.muted"·与导出各叠加层带原声混音一致·所见即所得）·syncPreviewMedia 跟播放头取帧+同起同停。
  //      〔用户 2026-07-16 真机反馈「剪辑器预览没声音·导出有」根因＝双轨录制里你的话音录在摄像头这条画中画叠加轨，早先叠加层预览一律静音→只导出才听得到；改为叠加层预览也放原声（全局静音/本段挂去掉声音·来回循环时才随之哑）〕。
  //   叠加轨界面入口已就位（素材面板「画中画」钮 / 画中画落区→appendMaterialAsOverlay 新建叠加轨·见下一条门禁），故播放头压到叠加片段时 activeOverlays 就实时列出对应小窗、所见即所得。
  //   改前必红：timeline.ts 尚无 overlayFramesAt、剪辑器尚无 activeOverlays/syncPreviewMedia/叠加 <video> 时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // ① 只有底轨（或没有视频轨）→无叠加帧（底轨走主预览·绝不把自己当叠加层）
  const one = T.addTrack(T.createProject(1280, 720), 'video');
  const po = T.addClip(one.project, one.trackId, { id: 'b', materialId: 'base', start: 0, duration: 10, inPoint: 0 });
  assert.deepStrictEqual(T.overlayFramesAt(po, 5), [], '只有底轨→无叠加帧');
  assert.deepStrictEqual(T.overlayFramesAt(T.createProject(1280, 720), 0), [], '没有视频轨→空');

  // ② 底轨 + 一条叠加轨：播放头落叠加片段内→一帧·sourceTime=inPoint+(t-start)·缺省右上角框·trackIndex 指 tracks 下标
  let q = T.createProject(1280, 720);
  const bt = T.addTrack(q, 'video'); q = bt.project;
  q = T.addClip(q, bt.trackId, { id: 'b0', materialId: 'base', start: 0, duration: 60, inPoint: 0 });
  const ot = T.addTrack(q, 'video'); q = ot.project;
  q = T.addClip(q, ot.trackId, { id: 'o0', materialId: 'cam', start: 10, duration: 15, inPoint: 2 });
  const f1 = T.overlayFramesAt(q, 13);
  assert.strictEqual(f1.length, 1, '播放头 13s 落叠加片段[10,25)内→一帧');
  assert.strictEqual(f1[0].clip.id, 'o0', '就是那条叠加片段');
  assert.strictEqual(f1[0].trackIndex, 1, 'trackIndex＝该叠加轨在 tracks 里的下标（底轨0·叠加轨1）');
  assert.strictEqual(f1[0].sourceTime, 5, 'sourceTime＝inPoint2+(13−10)=5（与底轨 sourceTimeAt 同一式子）');
  assert.deepStrictEqual(f1[0].box, T.DEFAULT_PIP_BOX, '没设 box→缺省右上角框');

  // ③ 区间左闭右开 [start, start+duration)：起点含·终点不含·外部空
  assert.strictEqual(T.overlayFramesAt(q, 10).length, 1, 't=start(10) 含');
  assert.strictEqual(T.overlayFramesAt(q, 25).length, 0, 't=start+duration(25) 不含（左闭右开·别与相邻段重复算）');
  assert.strictEqual(T.overlayFramesAt(q, 9.99).length, 0, '片段前→空');
  assert.strictEqual(T.overlayFramesAt(q, 30).length, 0, '片段后→空');

  // ④ 多条叠加轨同一时刻都活跃：返回自下而上（第2轨在前＝更下层·第3轨在后＝最顶层·末者画最顶）·各读自己的 box·trackIndex 指真实 tracks 下标
  let m = T.createProject(1000, 1000);
  const mb = T.addTrack(m, 'video'); m = mb.project;
  m = T.addClip(m, mb.trackId, { id: 'base0', materialId: 'B', start: 0, duration: 30, inPoint: 0 });
  const mo1 = T.addTrack(m, 'video'); m = mo1.project;
  m = T.addClip(m, mo1.trackId, { id: 'lower', materialId: 'L', start: 0, duration: 20, inPoint: 0, box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } });
  const mo2 = T.addTrack(m, 'video'); m = mo2.project;
  m = T.addClip(m, mo2.trackId, { id: 'upper', materialId: 'U', start: 0, duration: 20, inPoint: 0 });
  const fm = T.overlayFramesAt(m, 5);
  assert.strictEqual(fm.length, 2, '两条叠加轨都活跃→两帧');
  assert.strictEqual(fm[0].clip.id, 'lower', '数组首＝第2轨（更下层·先画）');
  assert.strictEqual(fm[0].trackIndex, 1, '第2轨 trackIndex＝1（底轨0·第2轨1）');
  assert.deepStrictEqual(fm[0].box, { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, '第2轨读它自己挂的 box');
  assert.strictEqual(fm[1].clip.id, 'upper', '数组末＝第3轨（最顶层·后画·与导出/引擎「后叠者在上」一致）');
  assert.strictEqual(fm[1].trackIndex, 2, '第3轨 trackIndex＝2（底轨0·第2轨1·第3轨2·全是视频轨顺次追加）');
  assert.deepStrictEqual(fm[1].box, T.DEFAULT_PIP_BOX, '第3轨没设 box→缺省右上角框');

  // ⑤ 底轨不当叠加层（哪怕播放头落底轨片段内也绝不返回底轨帧）
  assert.deepStrictEqual(T.overlayFramesAt(po, 5), [], '再确认：单底轨任何时刻都无叠加帧（底轨恒走主预览）');

  // —— 剪辑器分层渲染接线（读源码守「计算属性→模板→同步」三处真接上·所见即所得）——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/\boverlayFramesAt\b/.test(ed), 'StudioEditor 必须用 overlayFramesAt（叠加层活跃帧的单一可信来源·别在组件里另算一套）');
  assert.ok(/const\s+activeOverlays\s*=\s*computed\([\s\S]{0,160}overlayFramesAt\(\s*project\.value\s*,\s*playhead\.value\s*\)/.test(ed), 'activeOverlays 必须据 overlayFramesAt(project.value, playhead.value) 算此刻要叠的小窗');
  // 没裁剪的图片/视频叠加层（绝大多数）走 `{ ...boxStyle, objectFit: 'fill' }` 这条路径填满框——锚在这行唯一文本上（与 activeOverlays 里后加的「源图裁剪」分支解耦·不受其代码长度影响）。
  assert.ok(/activeOverlays\s*=\s*computed[\s\S]*?\.\.\.boxStyle,\s*objectFit:\s*'fill'/.test(ed), '画中画预览（没裁剪那条主路径）必须 objectFit:fill 填满整只框（与引擎没裁分支 scale=框宽:框高 逐像素对齐·所见即所得·用户 2026-07-18 等比拉伸填满框；缺省框＝素材比例故填满即不变形）');
  assert.ok(/activeOverlays\s*=\s*computed[\s\S]*?\.filter\(\s*\(o\)\s*=>\s*!!o\.url\s*\)/.test(ed), '解析不出素材地址的叠加片段必须略过（fallback 传空串→过滤·绝不摆黑窗/糊底轨脸冒充）');
  // 叠加 <video> v-for：函数 ref 收元素、放自己的原声（全局/本段静音时才哑）、按框绝对定位
  assert.ok(/v-for="ov in activeOverlays"/.test(ed), '必须 v-for 渲染每块画中画小窗');
  assert.ok(/:ref="\(el\)\s*=>\s*registerOverlayEl\(ov\.key,\s*el\)"/.test(ed), '叠加 <video> 必须用函数 ref registerOverlayEl 收元素（v-for 里可靠拿元素·供 syncPreviewMedia 定位取帧·用稳定 key 不用 clip.id 防分割后重载·用户 2026-07-26）');
  // 用户 2026-07-16「剪辑器预览没声音·导出有」根治：叠加层预览里放它自己的原声（不再一律静音），只有全局静音或本段挂「去掉声音/来回循环」才随之哑——双轨录制的话音（在摄像头这条画中画叠加轨）预览里也听得到，与导出所见即所得。
  assert.ok(/class="se-preview-overlay"[\s\S]{0,120}:muted="previewMuted\s*\|\|\s*ov\.muted"/.test(ed), '画中画预览小窗必须 :muted="previewMuted || ov.muted"（放自己的原声·仅全局静音或本段挂去掉声音/来回循环时才哑·所见即所得·绝不再一律静音只能导出才有声）');
  assert.ok(/activeOverlays\s*=\s*computed[\s\S]*?muted:\s*hasClipEffect\(\s*f\.clip\s*,\s*'mute'\s*\)\s*\|\|\s*clipHasBoomerang\(\s*f\.clip\s*\)/.test(ed), 'activeOverlays 必须给出每段的 muted（hasClipEffect mute ‖ clipHasBoomerang·与底轨 activeClipMuted 同口径·本段挂去掉声音/来回循环才哑）');
  assert.ok(/function\s+syncPreviewMedia[\s\S]{0,260}el\.muted\s*=\s*previewMuted\.value\s*\|\|\s*ov\.muted/.test(ed), 'syncPreviewMedia 必须命令式再钉 el.muted=previewMuted||ov.muted（双保险·部分浏览器不认 :muted 动态绑定·与底轨预览兜底同法）');
  // syncPreviewMedia 跟播放头取帧 + 同起同停 + 同倍速
  assert.ok(/function\s+syncPreviewMedia\s*\(\)/.test(ed), '必须有 syncPreviewMedia（把每块小窗定到该刻源秒·与底轨同起同停）');
  assert.ok(/syncPreview\s*\(\)\s*\{[\s\S]{0,400}syncPreviewMedia\(\)/.test(ed), 'syncPreview（底轨定帧）里必须一并 syncPreviewMedia（底轨/画中画同一处定帧·不各定各的）');
  assert.ok(/watch\(playhead,\s*\(\)\s*=>\s*syncPreviewMedia\(\),\s*\{\s*flush:\s*'post'\s*\}\)/.test(ed), '播放头一动→syncPreviewMedia（flush:post 在 DOM 更新后跑·本轮刚出现的小窗元素已挂载能拿到）');
  assert.ok(/watch\(playing,\s*\(\)\s*=>\s*\{[\s\S]{0,120}syncPreviewMedia\(\)/.test(ed), '播放/暂停翻转→画中画小窗一并起停（syncPreviewMedia·与底轨同起同停）');
  // CSS：叠在底轨之上、字幕之下·填满框（objectFit:fill·缺省框＝素材比例故填满不变形）·<video> 本体不吃指针（拖拽改位/缩放交给上方 se-overlay-handle 交互层·REQ 4e）
  assert.ok(/\.se-preview-overlay\s*\{[\s\S]{0,240}object-fit:\s*fill/.test(ed), '.se-preview-overlay 必须 object-fit:fill（填满整只框·与引擎没裁分支 scale=框宽:框高 对齐·用户 2026-07-18 等比拉伸填满框；裁过的图走 .se-preview-overlay-crop 另一路·不受本条约束）');
  assert.ok(/\.se-preview-overlay\s*\{[\s\S]{0,240}pointer-events:\s*none/.test(ed), '.se-preview-overlay 的 <video> 本体不吃指针（点画面仍能播放/暂停·拖拽改位/缩放由上方 se-overlay-handle 交互层接管·REQ 4e 已接通）');
});

test('录屏创作·叠加轨界面入口（用户 2026-07-16「叠加/画中画」第2件）：素材「画中画」钮 / 画中画落区→appendMaterialAsOverlay 新建叠加轨·缺省小窗·底轨没画面先垫底·可撤销', () => {
  // Loop 6b：把「画中画」从「预览地基」变成用户真能点出来的东西——素材面板每条素材一个「画中画」钮、时间线下方一条画中画落区，
  //   两处都走同一处 appendMaterialAsOverlay：新建一条叠加视频轨（追加末尾＝在「首轨底轨·其余叠加层」约定下自动成叠加层），
  //   把该素材以 DEFAULT_PIP_BOX 缺省右上角小窗叠在底轨画面上；一步 commit 可撤销；落定选中新片段、播放头跳其起点（分层预览即刻显示）。
  //   诚实边界：画中画得有底轨画面垫底才有意义——没有视频轨 / 首条视频轨还空着时，这块素材先作底轨（转 appendMaterialToTimeline），第一块画面永远铺满底轨。
  //   改前必红：剪辑器尚无 appendMaterialAsOverlay / 画中画钮 / 画中画落区时本条必红。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // ① 缺省小窗框来自纯核单一可信来源（别在组件里另写一份坐标）——pipDefaultBox 从 timeline 引入（按素材原始比例定形的缺省画中画框·只此一处来源·用户 2026-07-17 不变形）
  assert.ok(/import\s+\{[^}]*\bpipDefaultBox\b[^}]*\}\s+from\s+'\.\.\/utils\/timeline'/.test(ed), '必须从 ../utils/timeline 导入 pipDefaultBox（缺省画中画框按素材原始比例定形·单一可信来源·与导出/预览同一套·别在组件里另写一份坐标）');
  // ② appendMaterialAsOverlay：新建叠加视频轨 + 以 pipDefaultBox 按素材原始比例定缺省框 + 走 commit（可撤销）
  assert.ok(/function\s+appendMaterialAsOverlay\s*\(\s*materialId/.test(ed), '必须有 appendMaterialAsOverlay(materialId)（把素材叠成画中画的单一入口）');
  // 抽整段函数体来断言（非贪婪停在首个顶格 \n}·正好圈住整函数体）——不用「字节距离{0,N}」硬扛·函数体一长就误红（一类毛病同类处一起修）
  const overlayFn = (ed.match(/function\s+appendMaterialAsOverlay\s*\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/addTrack\(\s*p\s*,\s*'video'\s*\)/.test(overlayFn), 'appendMaterialAsOverlay 必须新建一条视频轨 addTrack(p,"video")（追加末尾＝自动成叠加层）');
  assert.ok(/box\s*=\s*pipDefaultBox\(m\.width/.test(overlayFn) && /addClip\([\s\S]{0,160}\bbox\b/.test(overlayFn), '叠加片段必须挂 pipDefaultBox(按素材原始比例定形的缺省右上角小窗·用户 2026-07-17 绝不压扁·之后 REQ 4e 拖拽改位/缩放才改它)');
  assert.ok(/commit\(\s*p\s*\)/.test(overlayFn), '叠成画中画必须走 commit(p)（一步可撤销·绝不就地改 project）');
  // ③ 底轨没画面垫底→视频先自己作底轨（画中画无从谈起·第一块画面永远铺满底轨）；图片作不了底轨→如实拦（断开「图片↔叠加」相互转派·绝不成环）
  assert.ok(/baseVt\.clips\.length\s*===?\s*0/.test(overlayFn), 'appendMaterialAsOverlay 必须判「没有底轨画面（没视频轨/首视频轨空着）」这一支');
  assert.ok(/appendMaterialToTimeline\(/.test(overlayFn), '没底轨画面时·视频素材必须转 appendMaterialToTimeline 先作底轨（画中画得有底垫）');
  // ④ 素材卡「画中画」钮：走同一处 appendMaterialAsOverlay（不另写一套）
  assert.ok(/class="se-material-pip"[\s\S]{0,120}@click\.stop="appendMaterialAsOverlay\(m\.id\)"/.test(ed), '每条素材必须有「画中画」钮 se-material-pip·点了走 appendMaterialAsOverlay(m.id)（同一逻辑只留一处）');
  assert.ok(/class="se-material-pip"[^>]*>\s*画中画\s*</.test(ed), '「画中画」钮文案必须是「画中画」（一眼看懂·别用生僻词）');
  // ⑤ 时间线下方「画中画」落区：拖素材进来同样走 appendMaterialAsOverlay
  assert.ok(/class="se-overlay-lane"/.test(ed), '时间线下方必须有一条画中画落区 se-overlay-lane（拖素材到这里叠成画中画）');
  assert.ok(/se-overlay-lane[\s\S]{0,200}@drop="onOverlayLaneDrop"/.test(ed), '画中画落区必须 @drop=onOverlayLaneDrop 接住拖放');
  assert.ok(/function\s+onOverlayLaneDrop\s*\([\s\S]{0,300}appendMaterialAsOverlay\(/.test(ed), 'onOverlayLaneDrop 落下必须走 appendMaterialAsOverlay（与素材卡「画中画」钮同一处·同一逻辑只留一处）');
  // ⑥ 落区拖入时要高亮（is-droptarget·和轨道落区同款手感·让用户知道能落这儿）
  assert.ok(/se-overlay-lane[\s\S]{0,160}is-droptarget/.test(ed), '拖拽中画中画落区必须能高亮 is-droptarget（明确「能落这儿」的落点反馈）');
});

test('录屏创作·字幕一键配音（用户 2026-07-16 字幕中枢第2件·B4）：audioFramesAt 音频轨活跃帧 + placeClipOnFreeTrack 就近落轨 + api.studioTts 打 /api/chat/tts + 剪辑器 voiceoverSelected 落音频轨·预览听得到·诚实无模型', async () => {
  // 「字幕→配音」把选中字幕的文字合成成配音、自动落到底部音频轨（对齐这句出现时刻），预览里听得到、导出真混进成片音轨。守四处：
  //   ① audioFramesAt(project,t)：返回所有音频轨（kind==='audio'）此刻活跃的片段帧（与 overlayFramesAt 同构·左闭右开·sourceTime=inPoint+(t−start)），供预览同步放声。
  //   ② placeClipOnFreeTrack(project,kind,clip)：把片段落到第一条同类型且此刻不撞车的轨（首尾相接不算撞·EPS 容差），都撞车才新建一轨——配音一句一句落、不互相盖。
  //   ③ api/studio.studioTts(text)：POST /api/chat/tts（与对话侧同一口语音合成·单一可信来源），成功回 blob·没配模型回 {noModel:true} 诚实告知·失败回人话 error。
  //   ④ StudioEditor：voiceoverSelected 调 studioTts→probe 真时长→落音频轨 placeClipOnFreeTrack→commit（可撤销）；没配模型不假装出声、如实提示去「模型」里配；音频轨也在预览里放声（activeAudios/audioEls/<audio>/syncPreviewMedia·所见即所得）。
  //   改前必红：timeline 无 audioFramesAt/placeClipOnFreeTrack、api 无 studioTts、组件无 voiceoverSelected/音频预览时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // —— ① audioFramesAt：只认音频轨·左闭右开·sourceTime 同式子 ——
  assert.deepStrictEqual(T.audioFramesAt(T.createProject(1280, 720), 0), [], '空项目→无音频帧');
  let q = T.createProject(1280, 720);
  const vt = T.addTrack(q, 'video'); q = vt.project; // 视频轨：绝不当音频帧
  q = T.addClip(q, vt.trackId, { id: 'v0', materialId: 'V', start: 0, duration: 30, inPoint: 0 });
  const at = T.addTrack(q, 'audio'); q = at.project;
  q = T.addClip(q, at.trackId, { id: 'a0', materialId: 'A', start: 10, duration: 8, inPoint: 2 });
  assert.deepStrictEqual(T.audioFramesAt(q, 5), [], 't=5 在音频片段[10,18)之前→空（视频轨在放但它不是音频帧）');
  const fa = T.audioFramesAt(q, 13);
  assert.strictEqual(fa.length, 1, 't=13 落音频片段[10,18)内→一帧');
  assert.strictEqual(fa[0].clip.id, 'a0', '就是那条音频片段');
  assert.strictEqual(fa[0].trackIndex, 1, 'trackIndex＝音频轨在 tracks 下标（视频轨0·音频轨1）');
  assert.strictEqual(fa[0].sourceTime, 5, 'sourceTime＝inPoint2+(13−10)=5（与底轨/叠加层同一式子）');
  assert.strictEqual(T.audioFramesAt(q, 10).length, 1, 't=start(10) 含（左闭）');
  assert.strictEqual(T.audioFramesAt(q, 18).length, 0, 't=start+duration(18) 不含（右开·别与相邻段重复放声）');

  // —— ② placeClipOnFreeTrack：就近落轨·撞车才新轨·首尾相接不算撞·纯不可变 ——
  const p = T.createProject(1280, 720);
  const r1 = T.placeClipOnFreeTrack(p, 'audio', { id: 'c1', materialId: 'A', start: 0, duration: 5, inPoint: 0 });
  assert.strictEqual(p.tracks.length, 0, '纯函数：原项目 tracks 不动（撑撤销/重做）');
  assert.strictEqual(r1.project.tracks.length, 1, '没有音频轨→新建一条落上去');
  assert.strictEqual(r1.project.tracks[0].kind, 'audio', '新建的是音频轨');
  const r2 = T.placeClipOnFreeTrack(r1.project, 'audio', { id: 'c2', materialId: 'A', start: 5, duration: 5, inPoint: 0 });
  assert.strictEqual(r2.project.tracks.length, 1, '首尾相接（5 接在 0..5 之后）不算撞→落同一条音频轨、不新增轨');
  assert.strictEqual(r2.trackId, r1.trackId, '落的就是那条既有音频轨');
  assert.strictEqual(r2.project.tracks[0].clips.length, 2, '同轨两段');
  const r3 = T.placeClipOnFreeTrack(r2.project, 'audio', { id: 'c3', materialId: 'A', start: 3, duration: 5, inPoint: 0 });
  assert.strictEqual(r3.project.tracks.length, 2, '与既有段[0,5)撞车（3..8 相交）→新建第二条音频轨（一句一句落·不互相盖）');
  assert.notStrictEqual(r3.trackId, r1.trackId, '落到新轨、不覆在旧段上');

  // —— ③ api/studio.studioTts：真实 POST /api/chat/tts，覆盖鉴权竞态与 noModel/error/blob 三态 ——
  const scope = globalThis as { localStorage?: unknown; window?: unknown };
  const previousStorage = scope.localStorage;
  const previousWindow = scope.window;
  const previousFetch = globalThis.fetch;
  const events: string[] = [];
  const storage = new Map<string, string>();
  scope.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  scope.window = {
    dispatchEvent: (event: { type?: string }) => { events.push(String(event?.type)); return true; },
  };
  const { createPinia, getActivePinia, setActivePinia } = await import('../../frontend/node_modules/pinia/dist/pinia.js');
  const previousPinia = getActivePinia();
  setActivePinia(createPinia());
  const { useAuthStore } = await import('../../frontend/src/stores/auth.js');
  const { studioTts } = await import('../../frontend/src/api/studio.js');
  const auth = useAuthStore();
  const admin = { username: 'admin', role: 'admin' as const, profileDir: 'default', permissions: {} };
  const jsonResponse = (body: unknown, status: number) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
  try {
    auth.setSession('studio-old', admin);
    let resolveOld!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => { resolveOld = resolve; });
    let seenRequest: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      seenRequest = { url: String(input), init };
      return oldResponse;
    }) as typeof fetch;
    const pending = studioTts('  字幕正文  ', { voiceId: 'voice-a', speed: 1.25 });
    auth.setSession('studio-new', admin);
    resolveOld(jsonResponse({ error: '旧会话已过期' }, 401));
    assert.deepEqual(await pending, { ok: false, error: '旧会话已过期' });
    assert.equal(auth.token, 'studio-new', '旧 401 不得清掉已切换的新会话');
    assert.deepEqual(events, [], '旧 401 不得广播登出');
    assert.ok(seenRequest, 'studioTts 必须实际发出请求');
    assert.equal(seenRequest.url, '/api/chat/tts');
    assert.equal(seenRequest.init?.method, 'POST');
    assert.equal(new Headers(seenRequest.init?.headers).get('Authorization'), 'Bearer studio-old');
    assert.deepEqual(JSON.parse(String(seenRequest.init?.body)), { text: '字幕正文', speed: 1.25, voiceId: 'voice-a' });

    auth.setSession('studio-current', admin);
    globalThis.fetch = (async () => jsonResponse({ error: '当前会话已过期' }, 401)) as typeof fetch;
    assert.deepEqual(await studioTts('当前'), { ok: false, error: '当前会话已过期' });
    assert.equal(auth.token, '', '当前会话的 401 必须清身份');
    assert.deepEqual(events, ['owlagent:unauthorized']);

    globalThis.fetch = (async () => jsonResponse({ noModel: true }, 200)) as typeof fetch;
    assert.deepEqual(await studioTts('无模型'), { ok: false, noModel: true }, '200 JSON 必须如实回 noModel，不冒充音频');
    globalThis.fetch = (async () => jsonResponse({ error: '合成失败' }, 500)) as typeof fetch;
    assert.deepEqual(await studioTts('失败'), { ok: false, error: '合成失败' });
    globalThis.fetch = (async () => new Response(Uint8Array.from([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    })) as typeof fetch;
    const audio = await studioTts('成功');
    if (!('blob' in audio)) assert.fail('成功响应必须带回真实音频 Blob');
    assert.equal(audio.ok, true);
    const blob = audio.blob;
    assert.ok(blob, '成功响应的音频 Blob 不得为空');
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3], '音频字节必须原样返回');
  } finally {
    globalThis.fetch = previousFetch;
    scope.localStorage = previousStorage;
    scope.window = previousWindow;
    setActivePinia(previousPinia);
  }







  // —— ④ StudioEditor：voiceoverSelected 落音频轨 + 诚实无模型 + 音频预览 ——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 引入三个新符号（音频活跃帧/落轨/配音接口·单一可信来源·别在组件里另算一套）
  assert.ok(/\baudioFramesAt\b/.test(ed), 'StudioEditor 必须用 audioFramesAt（音频轨活跃帧的单一可信来源）');
  assert.ok(/\bplaceClipOnFreeTrack\b/.test(ed), 'StudioEditor 必须用 placeClipOnFreeTrack（配音就近落轨·别在组件里另算一套）');
  assert.ok(/\bstudioTts\b/.test(ed), 'StudioEditor 必须用 studioTts 真打后端语音合成');
  // voiceoverSelected：取选中字幕文字→studioTts→落音频轨→commit（可撤销）
  assert.ok(/function\s+voiceoverSelected\s*\(\)/.test(ed), '必须有 voiceoverSelected（把选中字幕一键配音的单一入口）');
  assert.ok(/function\s+voiceoverSelected\s*\(\)[\s\S]{0,900}await\s+studioTts\(/.test(ed), 'voiceoverSelected 必须 await studioTts(...)（真去合成·不是画个假配音钮糊弄）');
  assert.ok(/function\s+voiceoverSelected\s*\(\)[\s\S]{0,1600}placeClipOnFreeTrack\(\s*project\.value\s*,\s*'audio'/.test(ed), '配音结果必须 placeClipOnFreeTrack(project.value,"audio",…) 落到音频轨（就近不撞车）');
  assert.ok(/function\s+voiceoverSelected\s*\(\)[\s\S]{0,1800}commit\(/.test(ed), '落轨必须走 commit（一步可撤销·绝不就地改 project）');
  // 诚实：没配模型如实提示去「模型」里配、不假装出声
  assert.ok(/function\s+voiceoverSelected\s*\(\)[\s\S]{0,900}res\.noModel[\s\S]{0,200}模型/.test(ed), '没配语音合成大模型（res.noModel）必须如实提示去「模型」里配·不假装出声（诚实红线·绝不产空音频糊弄）');
  // 音频预览：activeAudios 据 audioFramesAt·<audio> v-for·syncPreviewMedia 放声（所见即所得·绝不预览哑只导出才有声）
  assert.ok(/const\s+activeAudios\s*=\s*computed\([\s\S]{0,200}audioFramesAt\(\s*project\.value\s*,\s*playhead\.value\s*\)/.test(ed), 'activeAudios 必须据 audioFramesAt(project.value, playhead.value) 算此刻要放的配音/配乐');
  assert.ok(/v-for="au in activeAudios"/.test(ed), '必须 v-for 渲染每条音频轨的 <audio>（预览里放声）');
  assert.ok(/:ref="\(el\)\s*=>\s*registerAudioEl\(au\.key,\s*el\)"/.test(ed), '音频 <audio> 必须用函数 ref registerAudioEl 收元素（供 syncPreviewMedia 定位放声·用稳定 key 不用 clip.id 防分割后重载·用户 2026-07-26）');
  assert.ok(/function\s+syncPreviewMedia[\s\S]{0,1200}for\s*\(\s*const\s+au\s+of\s+activeAudios\.value\s*\)/.test(ed), 'syncPreviewMedia 必须遍历 activeAudios 把每条音频轨定到该刻源秒（预览听得到＝导出听得到·绝不预览哑只导出才有声·用户 2026-07-16「预览没声音·导出有」同一根治）');
  // 按钮：字幕轨属性里一个配音钮·点了走 voiceoverSelected·诚实回执位
  assert.ok(/@click="voiceoverSelected"/.test(ed), '字幕属性栏必须有配音钮·点了走 voiceoverSelected');
  assert.ok(/se-tts-note/.test(ed), '必须有配音回执位 se-tts-note（成功落轨/没配模型/失败都在这条如实说清·诚实不假装）');
});

test('录屏创作·画中画框写回纯函数 setClipBox（用户 2026-07-16「叠加/画中画」第3件·预览里拖拽改位/缩放的地基）：部分改·没放大留画布内·放大可超画布看局部·至少有面积·纯不可变·未知 id 不抛', async () => {
  // Loop 7a：把「预览里拖动/缩放画中画小窗」落到领域模型——一个纯函数把归一框 {x,y,w,h} 写回叠加片段，
  //   收口规则与读侧 resolveOverlayBox 同域：w/h 夹 [0.02, MAX_BOX_SCALE=8]（至少留一点面积·可放大到画布 8 倍＝拖角放大超出画布看局部细节·用户 2026-07-18）；
  //   x/y 走 clampBoxPos——没放大（w/h≤1）＝夹 [0,1−w]/[0,1−h] 拖不出画面外（**与旧口径逐字节一致·零回归**）；放大了（≥1）＝夹 [1−size,0] 平移选看局部且恒盖满画布。
  //   部分改（patch 只带要改的轴）、纯不可变（撑撤销/重做）、未知 id 原样返回同引用不抛。改前必红：timeline.ts 尚无 setClipBox 时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');
  let q = T.createProject(1280, 720);
  const vt = T.addTrack(q, 'video'); q = vt.project;
  q = T.addClip(q, vt.trackId, { id: 'ov', materialId: 'm', start: 0, duration: 10, inPoint: 0, box: { x: 0.5, y: 0.5, w: 0.3, h: 0.3 } });

  // ① 部分改：只挪位置（给 x/y）→ w/h 维持原值
  let r = T.setClipBox(q, 'ov', { x: 0.1, y: 0.2 });
  let b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: 0.1, y: 0.2, w: 0.3, h: 0.3 }, '只给 x/y→仅位置变、宽高不动（主流剪辑式拖动改位）');

  // ② 只缩放（给 w/h）→ x/y 维持原值
  r = T.setClipBox(q, 'ov', { w: 0.5, h: 0.4 });
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: 0.5, y: 0.5, w: 0.5, h: 0.4 }, '只给 w/h→仅大小变、位置不动（拖角缩放）');

  // ③ 越界收口：拖到画布外→整框夹回画布内（右下角不越出：x≤1−w, y≤1−h）
  r = T.setClipBox(q, 'ov', { x: 0.95, y: 0.95 }); // 0.95+0.3=1.25 越出
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: 0.7, y: 0.7, w: 0.3, h: 0.3 }, 'x 夹到 1−w=0.7·y 夹到 1−h=0.7（整框贴右下边、绝不拖出画面外）');
  r = T.setClipBox(q, 'ov', { x: -0.3, y: -0.5 });
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: 0, y: 0, w: 0.3, h: 0.3 }, 'x/y 负值夹到 0（贴左上边·拖不出画面外）');

  // ④ 尺寸收口：太小→夹到 0.02 下限（至少有面积·绝不缩成 0）；放大→可超过 1（拖角放大到超出画布看局部细节·至多画布 8 倍·用户 2026-07-18）
  r = T.setClipBox(q, 'ov', { w: 0.001, h: 0 });
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.strictEqual(b.w, 0.02, 'w 夹到下限 0.02（至少留一点面积）');
  assert.strictEqual(b.h, 0.02, 'h 夹到下限 0.02');
  // 拖大到超出画布（放大看局部）：w/h 留住放大倍数（不再缩回 1）；放大后 x/y 收口在 [1−size,0]＝盖满画布、平移选看哪块局部（此处 x=0.3/y=0.3 超上界 0 → 收到 0）
  r = T.setClipBox(q, 'ov', { x: 0.3, y: 0.3, w: 2, h: 5 });
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: 0, y: 0, w: 2, h: 5 }, 'w/h 放大到 2/5（超画布看局部·不缩回 1）·x/y 收到 0（放大后不能再往正向推露黑边）');
  // 放大后往负向拖＝平移选看另一块局部（x=−0.6 在 w=2 的合法域 [1−2,0]=[−1,0] 内→原样留住·画面仍盖满画布）
  r = T.setClipBox(q, 'ov', { x: -0.6, y: -0.6, w: 2, h: 2 });
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: -0.6, y: -0.6, w: 2, h: 2 }, '放大后负向平移在合法域内原样留住（选看另一块局部）');
  // 放大倍数封顶画布 8 倍（纵深防御·脏值/越界不至于让 scale 巨到吃爆内存）
  r = T.setClipBox(q, 'ov', { w: 20, h: 20 });
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: 0, y: 0, w: 8, h: 8 }, 'w/h 封顶 MAX_BOX_SCALE=8（画布 8 倍·防 scale 吃爆内存）·x/y 随之收到 0（盖满画布）');

  // ⑤ 非有限值忽略（维持当前轴·绝不写进 NaN/Infinity 毁框）
  r = T.setClipBox(q, 'ov', { x: NaN, w: Infinity });
  b = T.resolveOverlayBox(requiredClip(r, 'ov'));
  assert.deepStrictEqual(b, { x: 0.5, y: 0.5, w: 0.3, h: 0.3 }, 'NaN/Infinity 一律忽略→该轴维持原值（脏输入绝不毁框）');

  // ⑥ 未知 id：原样返回同一引用（绝不抛·绝不误改别的片段）
  assert.strictEqual(T.setClipBox(q, 'no-such', { x: 0.1 }), q, '未知 clipId→返回同一 project 引用（绝不抛·绝不误伤）');

  // ⑦ 纯不可变：原 project 一字不改（撤销/重做靠快照·就地改就废了）
  const before = JSON.stringify(q);
  T.setClipBox(q, 'ov', { x: 0.1, y: 0.1, w: 0.2, h: 0.2 });
  assert.strictEqual(JSON.stringify(q), before, 'setClipBox 绝不 mutate 原 project（返回新项目·撑撤销/重做）');

  // ⑧ 没设过 box 的「画中画（第2条视频轨=叠加层）」：以画中画缺省框为基底部分改（读侧 resolveOverlayBox 同一缺省·单一可信来源）
  //   注意用 addClip 到「第2条」视频轨才算叠加层——第1条视频轨是底轨（W6 起底轨缺省铺满画布，见 ⑨）。
  let q2 = T.createProject(1000, 1000);
  const base2 = T.addTrack(q2, 'video'); q2 = base2.project; // 第1条视频轨＝底轨
  q2 = T.addClip(q2, base2.trackId, { id: 'base2', materialId: 'm', start: 0, duration: 5, inPoint: 0 }); // 底轨·没挂 box
  const ovt2 = T.addTrack(q2, 'video'); q2 = ovt2.project; // 第2条视频轨＝叠加层（画中画）
  q2 = T.addClip(q2, ovt2.trackId, { id: 'ov2', materialId: 'm', start: 0, duration: 5, inPoint: 0 }); // 画中画·没挂 box
  const r2 = T.setClipBox(q2, 'ov2', { x: 0.2 });
  const b2 = T.resolveOverlayBox(requiredClip(r2, 'ov2'));
  assert.deepStrictEqual(b2, { x: 0.2, y: T.DEFAULT_PIP_BOX.y, w: T.DEFAULT_PIP_BOX.w, h: T.DEFAULT_PIP_BOX.h }, '没挂 box 的画中画→以画中画缺省框为基底、只改给到的轴（其余轴＝DEFAULT_PIP_BOX）');

  // ⑨ W6·底轨（主视频）也能像画中画一样拖动缩放：没设过 box 的底轨→以「铺满画布」为基底部分改（没拖过＝铺满，与老行为一字不差；一拖就从整幅缩进）
  const r3 = T.setClipBox(q2, 'base2', { w: 0.5, h: 0.5 });
  const b3 = T.resolveOverlayBox(requiredClip(r3, 'base2'));
  assert.deepStrictEqual(b3, { x: 0, y: 0, w: 0.5, h: 0.5 }, '底轨没挂 box→从铺满画布 FULL_CANVAS_BOX 起改（缩成半幅·贴左上·W6 底轨拖拽地基）');
});

test('录屏创作·四角拖拽放大超出画布看局部细节（用户 2026-07-18「图片和视频四角拖拽可改比例并放大超出画布·放大局部细节」）：放大倍数上限常量导出·clampBoxPos 主流剪辑式平移·放大框穿过读侧与导出计划不被缩回·没放大零回归', async () => {
  // 任务 #5：图片/视频四角拖到超出画布＝把画面放大、只看放大后的某块局部（超出画布的部分裁掉·预览舞台 overflow:hidden + 导出裁窗同口径）。
  //   地基＝放宽两处收口：w/h 可到 MAX_BOX_SCALE（画布 8 倍）、x/y 走 clampBoxPos（没放大留画布内＝零回归·放大了平移选看局部且盖满画布）。改前必红：timeline.ts 尚无 MAX_BOX_SCALE/clampBoxPos 时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // ① 放大倍数上限常量对外可用、＝画布 8 倍（与引擎 _BOX_MAX_SCALE 同口径·防脏值让 scale 巨到吃爆内存）
  assert.strictEqual(T.MAX_BOX_SCALE, 8, 'MAX_BOX_SCALE 导出且＝8（画布 8 倍放大上限·前后端同口径）');

  // ② clampBoxPos 主流剪辑式放大平移：没放大（size<1）＝旧口径 [0,1−size]（零回归）；放大（≥1）＝[1−size,0] 平移选看局部、恒盖满画布不露黑
  assert.strictEqual(T.clampBoxPos(0.9, 0.5), 0.5, '没放大·越右下界→1−size（小窗留画布内·与旧口径逐字节一致）');
  assert.strictEqual(T.clampBoxPos(-0.3, 0.5), 0, '没放大·越左上界→0（拖不出画面外）');
  assert.strictEqual(T.clampBoxPos(0.2, 0.5), 0.2, '没放大·界内→原样');
  assert.strictEqual(T.clampBoxPos(0.4, 2), 0, '放大·上界 0（框左上角贴画布左上·再往正推就露黑）');
  assert.strictEqual(T.clampBoxPos(-5, 2), -1, '放大·下界 1−size=−1（再往负推另一侧就露黑）');
  assert.strictEqual(T.clampBoxPos(-0.6, 2), -0.6, '放大·界内→原样（平移选看另一块局部）');
  assert.strictEqual(T.clampBoxPos(0.3, 1), 0, 'size=1 连续过渡→恒 0');

  // ③ 读侧 resolveOverlayBox 原样放行放大框（w/h>1 不再缩回 1·放大倍数就是拖出来的那么大），x/y 按放大平移域收口
  let p = T.createProject(720, 1280);
  const vt = T.addTrack(p, 'video'); p = vt.project;
  p = T.addClip(p, vt.trackId, { id: 'zoom', materialId: 'm', start: 0, duration: 5, inPoint: 0, box: { x: -0.25, y: -0.25, w: 1.5, h: 1.5 } });
  assert.deepStrictEqual(T.resolveOverlayBox(requiredClip(p, 'zoom')), { x: -0.25, y: -0.25, w: 1.5, h: 1.5 }, '放大 1.5 倍居中的框原样读回（放大看正中局部）');

  // ④ 放大的**底轨**框穿过导出计划不被缩回（引擎才能据此裁出放大局部）：底轨段五元 [idx,s,e,effs,box]·第 5 位 box 带 w/h>1 的放大框（第 4 位是效果链·此段空 []）
  const plan = T.timelineExportPlanComposite(p);
  assert.strictEqual(plan.segments.length, 1, '一段底轨');
  const seg = plan.segments[0] as any[];
  assert.ok(seg.length > 4 && seg[4] && typeof seg[4] === 'object', '底轨段带画面框（第 5 位·导出时逐段装框/裁窗）');
  assert.deepStrictEqual(seg[4], { x: -0.25, y: -0.25, w: 1.5, h: 1.5 }, '放大框原样进导出计划（引擎按它 scale→crop 出画布这扇窗·放大看局部·不缩回画布内）');

  // ⑤ 零回归：没放大的框（w/h≤1）读回与旧口径逐字节一致——贴右下的小窗仍收口在画布内
  let q = T.createProject(720, 1280);
  const vt2 = T.addTrack(q, 'video'); q = vt2.project;
  q = T.addClip(q, vt2.trackId, { id: 'a', materialId: 'm', start: 0, duration: 5, inPoint: 0 }); // 底轨
  const ot2 = T.addTrack(q, 'video'); q = ot2.project;
  q = T.addClip(q, ot2.trackId, { id: 'pip', materialId: 'm', start: 0, duration: 5, inPoint: 0, box: { x: 0.9, y: 0.9, w: 0.3, h: 0.3 } });
  const bp = T.resolveOverlayBox(requiredClip(q, 'pip'));
  assert.ok(Math.abs(bp.x - 0.7) < 1e-9 && Math.abs(bp.y - 0.7) < 1e-9, '没放大的画中画小窗贴右下→x/y 收到 1−w=0.7（整框留画布内·零回归）');
  assert.deepStrictEqual({ w: bp.w, h: bp.h }, { w: 0.3, h: 0.3 }, '没放大→w/h 原样（≤1 不受放大上限影响）');
});

test('录屏创作·画中画源图裁剪读写纯函数 + 导出计划带 crop + 预览裁剪视口样式（用户 2026-07-18「图片在线实时剪切」·非破坏裁剪·所见即所得）：resolveCrop 收口/满幅当不裁·setClipCrop 主流剪辑式收框·cropPreviewStyle 嵌套视口·导出真裁才带 crop·零回归', async () => {
  // 任务 #6：在线实时剪切＝叠加层（图片画中画）非破坏地只取素材里的某一块矩形（crop{x,y,w,h}·相对**素材本身** 0..1·左上原点）。
  //   与四角放大框 box 正交：box 决定画面摆画布哪/多大；crop 决定只取素材哪一块喂进这个框。满幅 {0,0,1,1}＝整幅都要＝不裁（各层与没裁逐字节一致·零回归）。
  //   改前必红：timeline.ts 尚无 MIN_CROP_SIZE/FULL_FRAME_CROP/resolveCrop/hasExplicitCrop/setClipCrop/cropPreviewStyle 时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // ① 常量对外可用（与引擎 _OVERLAY_CROP_MIN / 后端 0.02 同口径·防裁没了）
  assert.strictEqual(T.MIN_CROP_SIZE, 0.02, 'MIN_CROP_SIZE 导出且＝0.02（裁剪框最小占原图 2%·再小就裁没了）');
  assert.deepStrictEqual(T.FULL_FRAME_CROP, { x: 0, y: 0, w: 1, h: 1 }, '满幅裁剪框常量＝整幅（收到它一律当不裁）');

  // ② resolveCrop：没裁/非对象/缺任一有限数/满幅→null（不裁·该层与没裁逐字节一致·零回归）；真裁过→收口后给出
  assert.strictEqual(T.resolveCrop({} as any), null, '没 crop 字段→null（不裁）');
  assert.strictEqual(T.resolveCrop({ crop: 'x' } as any), null, '非对象 crop→null（不裁）');
  assert.strictEqual(T.resolveCrop({ crop: { x: 0, y: 0, w: 1, h: 1 } } as any), null, '满幅 {0,0,1,1}→null（整幅都要·当不裁·零回归）');
  assert.strictEqual(T.resolveCrop({ crop: { x: 0.1, y: 0.1, w: NaN, h: 0.5 } } as any), null, '缺任一有限数→null（不裁·不炸）');
  assert.deepStrictEqual(T.resolveCrop({ crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.5 } } as any), { x: 0.25, y: 0.1, w: 0.5, h: 0.5 }, '真裁过→收口后原样（取素材中偏左上一块）');
  //   收口：w/h 夹 [0.02,1]、x/y 夹 [0,1−w]/[0,1−h]（裁剪框整块落在源图内·绝不越界让引擎 crop 炸）
  assert.deepStrictEqual(T.resolveCrop({ crop: { x: 0.8, y: 0.8, w: 0.5, h: 0.5 } } as any), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, '右下越界→x/y 夹回 1−size（剪框整块落源图内）');
  assert.deepStrictEqual(T.resolveCrop({ crop: { x: -0.3, y: 0.2, w: 3, h: 0.001 } } as any), { x: 0, y: 0.2, w: 1, h: 0.02 }, 'w 出格夹到 1·h 太小抬到 0.02·x 负夹到 0（w=1 故 x∈[0,0]）');

  // ③ hasExplicitCrop：真裁过 true（UI 显示「裁剪中」标记）·满幅/没裁 false
  assert.strictEqual(T.hasExplicitCrop({ crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.5 } } as any), true, '真裁过→true');
  assert.strictEqual(T.hasExplicitCrop({ crop: { x: 0, y: 0, w: 1, h: 1 } } as any), false, '满幅→false（当不裁）');
  assert.strictEqual(T.hasExplicitCrop({} as any), false, '没裁→false');

  // ④ setClipCrop：从满幅起改·收口·纯不可变·满幅清字段·未知 id 原样返回不抛
  let p = T.createProject(1280, 720);
  const vt = T.addTrack(p, 'video'); p = vt.project;
  p = T.addClip(p, vt.trackId, { id: 'img', materialId: 'm', start: 0, duration: 5, inPoint: 0 });
  const p1 = T.setClipCrop(p, 'img', { w: 0.5, h: 0.5 });                    // 首次裁：从满幅缩成左上 0.5×0.5
  assert.deepStrictEqual(T.resolveCrop(requiredClip(p1, 'img')), { x: 0, y: 0, w: 0.5, h: 0.5 }, '首次裁从满幅起·只给 w/h 时 x/y 沿用满幅 0（取左上一块）');
  assert.strictEqual(requiredClip(p, 'img').crop, undefined, '纯不可变：原项目那段没被改（还没 crop）');
  const p2 = T.setClipCrop(p1, 'img', { x: 0.9, y: 0.9 });                   // 平移剪框选看另一块·越界收口
  assert.deepStrictEqual(T.resolveCrop(requiredClip(p2, 'img')), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, 'x/y 拖到右下越界→夹回 1−w/1−h（剪框整块落源图内）');
  const p3 = T.setClipCrop(p2, 'img', { x: 0, y: 0, w: 1, h: 1 });           // 拖回满幅→清字段回到不裁
  assert.strictEqual('crop' in requiredClip(p3, 'img'), false, '拖回满幅→清掉 crop 字段（回到不裁·工程存档不落这条冗余）');
  assert.strictEqual(T.setClipCrop(p1, 'nope', { w: 0.3 }), p1, '未知 id→原样返回同引用（绝不抛）');

  // ⑤ cropPreviewStyle：框内居中 letterbox 视口（与引擎 crop→scale=decrease→overlay 居中偏移逐像素同口径）+ img 放大平移露出选中块
  //   素材 1000×500·裁 {0.25,0.1,0.5,0.5} → 裁剪块 500×250（比例 2:1）；叠加框为**正方形**(boxAspect=1)：块更宽→贴框宽、上下留白→视口占框 100%×50%、纵向居中(top 25%)；
  //   img 宽高各 200%（裁一半→放 2 倍）；左移 −(0.25/0.5)·100=−50%·上移 −(0.1/0.5)·100=−20%
  const cs = T.cropPreviewStyle({ x: 0.25, y: 0.1, w: 0.5, h: 0.5 }, 1000, 500, 1);
  assert.ok(Math.abs(cs.boxWidthPct - 100) < 1e-9 && Math.abs(cs.boxHeightPct - 50) < 1e-9, '视口 contain 进框：块更宽→贴框宽 100%、高 50%（与引擎 force_original_aspect_ratio=decrease 一致）');
  assert.ok(Math.abs(cs.boxLeftPct - 0) < 1e-9 && Math.abs(cs.boxTopPct - 25) < 1e-9, '视口在框内居中：左 0%、上 (1−0.5)/2=25%（与引擎 overlay (bh−h)/2 居中偏移一致）');
  assert.ok(Math.abs(cs.imgWidthPct - 200) < 1e-9 && Math.abs(cs.imgHeightPct - 200) < 1e-9, 'img 相对视口放大 100/w %、100/h %（裁一半→放 2 倍）');
  assert.ok(Math.abs(cs.imgLeftPct - -50) < 1e-9 && Math.abs(cs.imgTopPct - -20) < 1e-9, 'img 左移 −x/w·100 %、上移 −y/h·100 %（把选中矩形推到视口左上·不变形）');
  //   裁剪块比例＝叠加框比例时视口铺满整框（不留白）：素材 1000×500 裁 {0,0,1,0.5} → 块 1000×250(4:1)·框也 4:1(boxAspect=4)
  const csFull = T.cropPreviewStyle({ x: 0, y: 0, w: 1, h: 0.5 }, 1000, 500, 4);
  assert.ok(Math.abs(csFull.boxWidthPct - 100) < 1e-9 && Math.abs(csFull.boxHeightPct - 100) < 1e-9, '裁剪块比例＝框比例→视口铺满整框(100%×100%·不留白)');
  //   素材尺寸/框比例缺失（0）→按 1 兜底·恒有限值不除零不 NaN
  const cs0 = T.cropPreviewStyle({ x: 0, y: 0, w: 0.5, h: 0.5 }, 0, 0, 0);
  assert.ok([cs0.boxWidthPct, cs0.boxHeightPct, cs0.imgWidthPct, cs0.imgLeftPct].every((n) => Number.isFinite(n)), '素材尺寸/框比例缺失（0）→按 1 兜底·恒有限值·不除零不 NaN');

  // ⑥ 导出计划：只有真裁过的叠加层才带 crop 键（引擎据此在装框前先裁出选中矩形）·没裁不带（八元字段逐字节维持·零回归）
  let q = T.createProject(720, 1280);
  const b = T.addTrack(q, 'video'); q = b.project;
  q = T.addClip(q, b.trackId, { id: 'base', materialId: 'v', start: 0, duration: 6, inPoint: 0 });   // 底轨（不进 overlays）
  const o1 = T.addTrack(q, 'video'); q = o1.project;
  q = T.addClip(q, o1.trackId, { id: 'pic', materialId: 'img', start: 1, duration: 3, inPoint: 0, box: { x: 0.6, y: 0.05, w: 0.35, h: 0.35 }, crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.5 } });
  const o2 = T.addTrack(q, 'video'); q = o2.project;
  q = T.addClip(q, o2.trackId, { id: 'plain', materialId: 'img2', start: 1, duration: 3, inPoint: 0, box: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 } });   // 没裁的叠加层
  const plan = T.timelineExportPlanComposite(q);
  const withCrop = plan.overlays.find((v: any) => Math.abs(v.x - 0.6) < 1e-9);
  const noCrop = plan.overlays.find((v: any) => Math.abs(v.x - 0.1) < 1e-9);
  assert.ok(withCrop && (withCrop as any).crop, '真裁过的叠加层导出计划带 crop（引擎装框前先裁出选中矩形·所见即所得）');
  assert.deepStrictEqual((withCrop as any).crop, { x: 0.25, y: 0.1, w: 0.5, h: 0.5 }, 'crop 原样进导出计划（与预览/引擎同口径）');
  assert.ok(noCrop && !('crop' in (noCrop as any)), '没裁的叠加层导出计划不带 crop 键（零回归·八元字段逐字节维持）');
});

test('录屏创作·画中画旋转/不透明度读写纯函数（用户「叠加/画中画」主流剪辑式变换·预览 CSS 与导出引擎同口径的地基）：缺省 0/1·夹到合法范围·opacity 缺省必须 1 不是 0·纯不可变·未知 id 不抛', async () => {
  // 画中画整体旋转（度·缺省 0＝不转）/不透明度（0..1·缺省 1＝全不透明）：读侧 resolveClipRotate/resolveClipOpacity、写侧 setClipRotate/setClipOpacity。
  //   **opacity 缺省必须是 1（全不透明）不是 0**：缺省当 0 会让没设过透明度的老叠加层全变隐形＝毁灭性回归。改前必红：timeline.ts 尚无这四个纯核时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');
  let q = T.createProject(1280, 720);
  const vt = T.addTrack(q, 'video'); q = vt.project;
  q = T.addClip(q, vt.trackId, { id: 'ov', materialId: 'm', start: 0, duration: 10, inPoint: 0, box: { x: 0.5, y: 0.5, w: 0.3, h: 0.3 } });
  const clip0 = requiredClip(q, 'ov');

  // ① 缺省：没设过 rotate→0（不转）、没设过 opacity→1（全不透明·零回归红线：绝不是 0/隐形）
  assert.strictEqual(T.resolveClipRotate(clip0), 0, '没设过旋转→缺省 0（不转）');
  assert.strictEqual(T.resolveClipOpacity(clip0), 1, '没设过不透明度→缺省 1（全不透明·绝不是 0/隐形·毁灭性回归红线）');

  // ② 写旋转：写回后读回一致；越界夹到 [-360,360]
  let r = T.setClipRotate(q, 'ov', 30);
  assert.strictEqual(T.resolveClipRotate(requiredClip(r, 'ov')), 30, '写 30°→读回 30°');
  assert.strictEqual(T.resolveClipRotate(requiredClip(T.setClipRotate(q, 'ov', 500), 'ov')), 360, 'rotate 越上界→夹到 360');
  assert.strictEqual(T.resolveClipRotate(requiredClip(T.setClipRotate(q, 'ov', -500), 'ov')), -360, 'rotate 越下界→夹到 -360');
  // 非有限值→当 0（绝不写 NaN 毁数据）
  assert.strictEqual(T.resolveClipRotate(requiredClip(T.setClipRotate(q, 'ov', NaN), 'ov')), 0, 'rotate 非有限数→当 0');

  // ③ 写不透明度：写回后读回一致；越界夹到 [0,1]
  r = T.setClipOpacity(q, 'ov', 0.5);
  assert.strictEqual(T.resolveClipOpacity(requiredClip(r, 'ov')), 0.5, '写 0.5→读回 0.5');
  assert.strictEqual(T.resolveClipOpacity(requiredClip(T.setClipOpacity(q, 'ov', 1.7), 'ov')), 1, 'opacity 越上界→夹到 1');
  assert.strictEqual(T.resolveClipOpacity(requiredClip(T.setClipOpacity(q, 'ov', -0.3), 'ov')), 0, 'opacity 越下界→夹到 0');
  // 非有限值→当 1（全不透明·绝不静默把画中画整层变隐形）
  assert.strictEqual(T.resolveClipOpacity(requiredClip(T.setClipOpacity(q, 'ov', NaN), 'ov')), 1, 'opacity 非有限数→当 1（绝不变隐形）');

  // ④ 纯不可变：原 project 一字不改（撤销/重做靠快照）
  const before = JSON.stringify(q);
  T.setClipRotate(q, 'ov', 45); T.setClipOpacity(q, 'ov', 0.6);
  assert.strictEqual(JSON.stringify(q), before, 'setClipRotate/setClipOpacity 绝不 mutate 原 project（返回新项目·撑撤销/重做）');

  // ⑤ 未知 id：原样返回同一引用（绝不抛·绝不误改别的片段）
  assert.strictEqual(T.setClipRotate(q, 'no-such', 30), q, 'setClipRotate 未知 clipId→返回同一 project 引用（绝不抛）');
  assert.strictEqual(T.setClipOpacity(q, 'no-such', 0.5), q, 'setClipOpacity 未知 clipId→返回同一 project 引用（绝不抛）');

  // ⑥ 导出计划零回归：不设旋转/透明度的画中画→导出叠加层条目仍是八字段（绝不凭空多出 rotate/opacity）
  let q2 = T.createProject(1280, 720);
  const b2 = T.addTrack(q2, 'video'); q2 = b2.project;
  q2 = T.addClip(q2, b2.trackId, { id: 'base', materialId: 'mv', start: 0, duration: 6, inPoint: 0 });
  const ov2 = T.addTrack(q2, 'video'); q2 = ov2.project;
  q2 = T.addClip(q2, ov2.trackId, { id: 'pip', materialId: 'mv', start: 0, duration: 4, inPoint: 0, box: { x: 0.6, y: 0.05, w: 0.35, h: 0.35 } });
  const plan0 = T.timelineExportPlanComposite(q2);
  assert.strictEqual(plan0.overlays.length, 1, '一条画中画→计划里一条叠加层');
  assert.deepStrictEqual(Object.keys(plan0.overlays[0]).sort(), ['e', 'h', 's', 'source', 't', 'w', 'x', 'y'], '不设旋转/透明度→叠加层条目八字段·绝不多出 rotate/opacity（零回归）');
  // 设了旋转/透明度→导出计划如实带上（预览与导出同口径·所见即所得）
  const q3 = T.setClipOpacity(T.setClipRotate(q2, 'pip', 20), 'pip', 0.4);
  const plan1 = T.timelineExportPlanComposite(q3);
  assert.strictEqual(plan1.overlays[0].rotate, 20, '设了旋转→导出计划带 rotate=20');
  assert.strictEqual(plan1.overlays[0].opacity, 0.4, '设了透明度→导出计划带 opacity=0.4');
});

test('录屏创作·画中画旋转/不透明度接线（用户「叠加/画中画」主流剪辑式变换·预览与导出所见即所得）：属性栏滑块/数值→setClipRotate/setClipOpacity 写回·预览把 transform:rotate+opacity 只上内容不上把手·底轨不显这组控件', () => {
  // 把「画中画整体旋转/不透明度」从纯核（上一条已单测）接到剪辑器界面上：属性栏一组滑块+数值→commit(setClipRotate/setClipOpacity)（可撤销）、
  //   预览 activeOverlays 把 transform:rotate + opacity 写进内容 style（<video>/<img>），**不写进拖拽把手 boxStyle**（把手保持轴对齐·REQ 4e 拖拽/缩放几何不受影响·零回归）；
  //   旋转/透明度只对画中画显（selRotate/selOpacity 靠 selIsPip 判·底轨主视频不转不淡·与引擎一致）。改前必红：剪辑器尚无这套接线时本条必红。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 真复用纯核（别在组件里另写一套收口）：从 ../utils/timeline 引入四个纯核
  assert.ok(/\bresolveClipRotate\b/.test(ed), '必须引入 resolveClipRotate（读画中画旋转·单一可信来源）');
  assert.ok(/\bresolveClipOpacity\b/.test(ed), '必须引入 resolveClipOpacity（读画中画不透明度·单一可信来源）');
  assert.ok(/\bsetClipRotate\b/.test(ed), '必须引入 setClipRotate（写回画中画旋转·收口逻辑只留一处）');
  assert.ok(/\bsetClipOpacity\b/.test(ed), '必须引入 setClipOpacity（写回画中画不透明度·收口逻辑只留一处）');

  // ② 预览：activeOverlays 每帧读 resolveClipRotate/resolveClipOpacity，并把 transform:rotate + opacity 写进内容 style
  assert.ok(/activeOverlays\s*=\s*computed[\s\S]{0,1400}rotate:\s*resolveClipRotate\(\s*f\.clip\s*\)/.test(ed), 'activeOverlays 必须每帧读 resolveClipRotate(f.clip)（预览旋转与导出同口径·所见即所得）');
  assert.ok(/activeOverlays\s*=\s*computed[\s\S]{0,1400}opacity:\s*resolveClipOpacity\(\s*f\.clip\s*\)/.test(ed), 'activeOverlays 必须每帧读 resolveClipOpacity(f.clip)（预览透明度与导出同口径）');
  assert.ok(/style\.transform\s*=\s*`rotate\(\$\{[^}]*rotate[^}]*\}deg\)`/.test(ed), '预览必须把 transform:rotate 写进内容 style（非缺省才写·绕内容中心＝框中心·与引擎 rotate 绕框中心一致）');
  assert.ok(/style\.opacity\s*=\s*Math\.max\(0, Math\.min\(1, o\.opacity \* fadeOp\)\)/.test(ed), '预览必须把 opacity（× 淡入淡出系数）写进内容 style（非缺省才写·与引擎 colorchannelmixer×fade 同口径）');
  // 关键零回归：旋转/透明度只写进内容 style，绝不写进拖拽把手 boxStyle（把手轴对齐·拖拽几何不变）
  assert.ok(!/boxStyle\.transform\s*=/.test(ed) && !/boxStyle\.opacity\s*=/.test(ed), '旋转/透明度绝不写进 boxStyle（拖拽把手必须保持轴对齐·REQ 4e 拖拽/缩放数学零影响）');

  // ③ 属性栏控件：只对画中画显（selRotate/selOpacity 靠 selIsPip 判）·滑块拖动 @input→live* 实时预览、松手/数值框 @change→apply* 落定
  assert.ok(/selRotate\s*=\s*computed[\s\S]{0,160}selIsPip\.value[\s\S]{0,120}resolveClipRotate/.test(ed), 'selRotate 必须靠 selIsPip 判（只画中画显·底轨不转）并读 resolveClipRotate');
  assert.ok(/selOpacity\s*=\s*computed[\s\S]{0,160}selIsPip\.value[\s\S]{0,120}resolveClipOpacity/.test(ed), 'selOpacity 必须靠 selIsPip 判（只画中画显·底轨不淡）并读 resolveClipOpacity');
  assert.ok(/v-if="selRotate !== null"/.test(ed), '旋转/透明度控件必须 v-if="selRotate !== null"（非画中画不显这组控件）');
  // 滑块拖动 @input 走 live*（实时预览·不进历史）、松手 @change 走 apply*（落定一步）——两个事件都要绑上（缺一不可：只 @input 会灌历史·只 @change 拖动时不刷预览）
  assert.ok(/@input="liveRotate\(/.test(ed) && /@change="applyRotate\(/.test(ed), '「旋转」滑块必须 @input=liveRotate（拖时实时预览）+ @change=applyRotate（松手落定）');
  assert.ok(/@input="liveOpacityPct\(/.test(ed) && /@change="applyOpacityPct\(/.test(ed), '「不透明度」滑块必须 @input=liveOpacityPct（拖时实时预览）+ @change=applyOpacityPct（松手落定）');

  // ④ 防撤销灌水（用户 2026-07-18）：滑块一次连续拖动只压一步撤销——与画中画拖窗同铁律「拖时预览·松手压栈」。
  //   live*：拖动中走 liveScalarEdit 直接换 project.value 实时预览、绝不进历史；apply*：松手走 endScalarEdit 落定；只有 endScalarEdit 才真 commitFrom 压一步。
  assert.ok(/function\s+liveRotate\b[\s\S]{0,220}liveScalarEdit\(\s*setClipRotate\(/.test(ed), 'liveRotate 必须走 liveScalarEdit(setClipRotate(...))（拖时实时预览·不进历史）');
  assert.ok(/function\s+liveOpacityPct\b[\s\S]{0,220}liveScalarEdit\(\s*setClipOpacity\(/.test(ed), 'liveOpacityPct 必须走 liveScalarEdit(setClipOpacity(...))（拖时实时预览·不进历史）');
  assert.ok(/function\s+applyRotate\b[\s\S]{0,260}endScalarEdit\(\s*setClipRotate\(/.test(ed), 'applyRotate 必须走 endScalarEdit(setClipRotate(...))（松手落定·整段拖动只压一步）');
  assert.ok(/function\s+applyOpacityPct\b[\s\S]{0,260}endScalarEdit\(\s*setClipOpacity\(/.test(ed), 'applyOpacityPct 必须走 endScalarEdit(setClipOpacity(...))（松手落定·整段拖动只压一步）');
  // 拖动预览这一路绝不进历史：liveScalarEdit 只换 project.value（实时预览）、绝不 commit/commitFrom；落定收口在 endScalarEdit 走 commitFrom（整段拖动只压一步·可撤销）。
  assert.ok(/function\s+liveScalarEdit\b[\s\S]{0,120}project\.value\s*=\s*next/.test(ed), 'liveScalarEdit 拖动预览必须直接换 project.value（实时预览）');
  assert.ok(!/function\s+liveScalarEdit\b[\s\S]{0,120}\bcommit(From)?\(/.test(ed), 'liveScalarEdit 绝不 commit/commitFrom（拖动过程不进历史·防撤销灌水）');
  assert.ok(/function\s+endScalarEdit\b[\s\S]{0,320}commitFrom\(/.test(ed), 'endScalarEdit 必须以 commitFrom 落定（整段拖动只压一步·可撤销）');
});

test('录屏创作·画中画旋转/不透明度滑块「一次连续拖动只压一步撤销」（用户 2026-07-18·防撤销灌水）：拖动过程 @input 只实时预览不进历史·松手 @change 才落定一步·撤销一次即回到起拖前（不是撤几十次）', async () => {
  // 复现剪辑器里旋转/不透明度滑块的「拖时预览·松手压栈」状态机（与画中画拖窗同一套铁律·StudioEditor.vue line 3881），
  //   并直接跑真正的撤销栈原语 pushCommit/popUndo（与「返回上一步」面板同一套·pptUndoRedo）——证明：
  //   一次拖动（滑块连发几十次 @input）＋一次松手（@change）只压 **一** 步撤销，撤销一次即回到起拖前的值（而不是要撤几十次·防灌水的核心行为）。
  const { pushCommit, popUndo } = await import('../../frontend/src/utils/pptUndoRedo.js');
  const CAP = 200;
  // —— 复刻组件里那台极简状态机（project＝当前编辑态·past＝撤销栈·scalarSnap＝起拖那刻的改前快照）——
  let project: { rotate: number } = { rotate: 0 };
  let past: string[] = [];
  let scalarSnap: string | null = null;
  const reset = (r: number) => { project = { rotate: r }; past = []; scalarSnap = null; };
  // liveScalarEdit：首帧记一次改前快照，之后每帧只换 project·绝不动 past（拖动过程不进历史）。
  const live = (r: number) => { if (scalarSnap === null) scalarSnap = JSON.stringify(project); project = { rotate: r }; };
  // endScalarEdit：以起拖快照当改前快照·净值真变了才 pushCommit 压一步·没变则还原、绝不塞空历史（commitFrom 的清空 future 这里不建模）。
  const end = (r: number) => {
    const before = scalarSnap ?? JSON.stringify(project);
    scalarSnap = null;
    const next = { rotate: r };
    if (JSON.stringify(next) === before) { project = JSON.parse(before); return; }
    past = pushCommit(past, before, CAP); project = next;
  };
  const undo = () => { const s = popUndo(past, [], JSON.stringify(project)); if (!s) return; past = s.past; project = JSON.parse(s.applied); };

  // ① 一次拖动（@input×40：0→…→50）＋一次松手（@change 50）＝只压 1 步撤销
  reset(0);
  for (let i = 1; i <= 40; i++) live(i * 1.25); // 一路拖到 50·全程实时预览
  assert.strictEqual(past.length, 0, '拖动过程（几十次 @input）绝不进历史——防撤销灌水的核心');
  assert.strictEqual(project.rotate, 50, '拖动过程实时预览到最新值（所见即所得）');
  end(50); // 松手落定
  assert.strictEqual(past.length, 1, '整段拖动（几十次 @input＋一次松手）只压 1 步撤销');
  assert.strictEqual(project.rotate, 50, '落定后就是松手那一刻的值');
  // ② 撤销一次即回到起拖前（不是撤几十次）
  undo();
  assert.strictEqual(project.rotate, 0, '撤销一次即回到起拖前（0）——证明整段拖动只算一步');
  assert.strictEqual(past.length, 0, '撤销后撤销栈清空');

  // ③ 拖出去又拖回原位（净值没变）：绝不塞空历史（点一下只选中·不留空撤销）
  reset(30);
  live(35); live(30);
  end(30);
  assert.strictEqual(past.length, 0, '净值没变（拖回原位）绝不塞空历史');
  assert.strictEqual(project.rotate, 30, '还原到起拖前的值');

  // ④ 数值框直接键入（无 @input 实时预览·scalarSnap 始终 null）：以当前值当改前快照·同样压 1 步、可撤销
  reset(10);
  end(45);
  assert.strictEqual(past.length, 1, '数值框直接键入落定压 1 步（与滑块松手同为一步）');
  assert.strictEqual(project.rotate, 45, '落定为键入值');
  undo();
  assert.strictEqual(project.rotate, 10, '撤销回到键入前');
});

test('录屏创作·主视频/画中画「按原始比例摆放」与「一键恢复原始比例」纯函数 baseFitBox / restoreBoxAspect（用户 2026-07-17「竖版放横版录屏·主视频拖不动也无法缩放」+「选中后按 Shift 恢复原始尺寸比例」）：新素材按原始比例居中信箱·拉伸后可保中心收回原比例·探不到尺寸不乱动', async () => {
  // 用户 2026-07-17 两条硬需求各落到一个纯函数、组件只调它（收口几何只留一处·单一可信来源）：
  //   ① 图片/视频刚进轨道、或主视频没拖过时，按**素材原始尺寸比例**居中摆放（横版录屏放进竖版画布＝铺满宽、上下留黑边的居中信箱，绝不拉伸压扁）→ baseFitBox。
  //   ② 任意拖角改过大小/比例致画面被拉伸后，选中它按 Shift（或点面板「恢复原始比例」）能**保持中心不动**地收回素材原始宽高比 → restoreBoxAspect。
  //   改前必红：timeline.ts 尚无 baseFitBox / restoreBoxAspect 时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');
  const near = (got: number, want: number, msg: string) => assert.ok(Math.abs(got - want) < 1e-9, `${msg}（得 ${got}·应 ${want}）`);

  // —— ① baseFitBox：横版素材(1920×1080)放进竖版画布(1080×1920)＝铺满宽、上下留黑边的居中信箱（框比例＝素材比例·零拉伸）——
  let b = T.baseFitBox(1920, 1080, 1080, 1920);
  near(b.w, 1, '横版进竖版：宽铺满画布');
  near(b.h, 0.31640625, '横版进竖版：高＝按 16:9 比例缩');
  near(b.x, 0, '横版进竖版：左右贴边 x=0');
  near(b.y, 0.341796875, '横版进竖版：上下居中留黑边');
  near((b.w * 1080) / (b.h * 1920), 1920 / 1080, '信箱框实际观感比例＝素材原始 16:9（绝不压扁）');

  // 素材与画布同比例→铺满整幅（与老「底轨铺满画布」一字不差·零回归）
  assert.deepStrictEqual(T.baseFitBox(1280, 720, 1280, 720), { x: 0, y: 0, w: 1, h: 1 }, '素材与画布同比例→铺满整幅（FULL_CANVAS·零回归）');

  // 竖版素材(1080×1920)放进横版画布(1920×1080)＝高铺满、左右留黑边的居中信箱
  b = T.baseFitBox(1080, 1920, 1920, 1080);
  near(b.h, 1, '竖版进横版：高铺满');
  near(b.w, 0.31640625, '竖版进横版：宽＝按比例缩');
  near(b.y, 0, '竖版进横版：上下贴边 y=0');
  near(b.x, 0.341796875, '竖版进横版：左右居中留黑边');

  // 探不到素材/画布尺寸(任一非正)→退回铺满整幅（无从判断比例就不乱摆·绝不产 0 面积框）
  assert.deepStrictEqual(T.baseFitBox(0, 1080, 1080, 1920), { x: 0, y: 0, w: 1, h: 1 }, '素材宽为 0→退回铺满（探不到尺寸就不乱摆）');
  assert.deepStrictEqual(T.baseFitBox(1920, 1080, 1080, 0), { x: 0, y: 0, w: 1, h: 1 }, '画布高为 0→退回铺满');

  // —— ② restoreBoxAspect：把被拉伸变形的框「保持中心不动」收回素材原始比例（选中后按 Shift / 点「恢复原始比例」）——
  //   素材 2:1(2000×1000)、方画布(1000×1000)：目标观感比例 targetWH=2.0（用整比例让浮点结果精确好断言）。
  // 变形框 0.8×0.8(方·观感 1:1) → 偏方，按宽定高收成 0.8×0.4(观感 2:1)·中心(0.5,0.5)不动
  let r = T.restoreBoxAspect({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, 2000, 1000, 1000, 1000);
  near(r.w, 0.8, '收回原比例：宽保持（偏方→按宽定高）');
  near(r.h, 0.4, '收回原比例：高收到 2:1');
  near(r.x + r.w / 2, 0.5, '收回原比例：中心 X 不动');
  near(r.y + r.h / 2, 0.5, '收回原比例：中心 Y 不动');
  near((r.w * 1000) / (r.h * 1000), 2, '收回后观感比例＝素材原始 2:1');

  // 变形框 1.0×0.4(过宽·观感 2.5:1) → 偏宽，按高定宽收成 0.8×0.4(观感 2:1)·中心不动
  r = T.restoreBoxAspect({ x: 0, y: 0.3, w: 1.0, h: 0.4 }, 2000, 1000, 1000, 1000);
  near(r.w, 0.8, '过宽框→按高定宽收窄');
  near(r.h, 0.4, '过宽框→高不变');
  near(r.x + r.w / 2, 0.5, '过宽框收回：中心 X 不动');
  near(r.y + r.h / 2, 0.5, '过宽框收回：中心 Y 不动');

  // 已是原始比例（方素材 1:1、方画布、框也方）→ 原样返回（不乱缩·Shift 因此不打扰「Shift＋方向键跳秒」等常规操作）
  assert.deepStrictEqual(T.restoreBoxAspect({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, 1000, 1000, 1000, 1000), { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, '已是原始比例→原样返回（不乱缩）');

  // 探不到素材尺寸→原样返回（无从判断比例就不动）
  assert.deepStrictEqual(T.restoreBoxAspect({ x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, 0, 1000, 1000, 1000), { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, '探不到素材尺寸→原样不动');
});

test('录屏创作·预览里拖拽/缩放画中画小窗接线（用户 2026-07-16「叠加/画中画」第3件·主流剪辑式所见即所得）：小窗上一层交互层接指针→拖窗体移动/拖四角缩放→写回 setClipBox·过程实时预览·松手 commitFrom 可撤销', () => {
  // Loop 7b：把「预览里拖动/缩放画中画小窗」从纯核（上一条 setClipBox 已单测）接到剪辑器界面上——
  //   底轨 <video> 与叠加 <video> 都不吃指针，另起一层「画中画交互层」se-overlay-handle 盖在每块小窗上接住指针：
  //   拖窗体＝移动、拖四角把手＝缩放（对角固定）；过程只实时预览（直接换 project.value·不进历史），松手 pointerup 才 commitFrom 落定一步（可撤销）——与时间线拖拽同一套铁律。
  //   位移换算：像素位移 ÷ 画布(stageEl)像素尺寸＝归一位移（与叠加框 x/y/w/h 同口径），写回统一走纯核 setClipBox（自动收口画布内）。改前必红：剪辑器尚无 se-overlay-handle / beginBoxDrag / setClipBox 接线时本条必红。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 真复用纯核（别在组件里另写一套收口几何）：从 ../utils/timeline 引入 setClipBox（写回）与 resolveOverlayBox（读当前框）
  assert.ok(/\bsetClipBox\b/.test(ed), '必须从 ../utils/timeline 引入并使用 setClipBox（画中画框写回的单一可信来源·收口逻辑只留一处）');
  assert.ok(/\bresolveOverlayBox\b/.test(ed), '必须用 resolveOverlayBox 读当前框（按下那刻取 origBox·与导出/预览同一口径）');

  // ② 画布容器 ref：换算位移要按画布真实像素尺寸（拖 100px 在小画布 = 更大的归一位移·必须按实际渲染尺寸算·不能写死）
  assert.ok(/const stageEl = ref/.test(ed), '必须有 stageEl 引用（预览画布容器·量像素尺寸把位移换算成归一框）');
  assert.ok(/:ref="ctx\.stageEl"\s+class="se-stage"/.test(ed), 'stageEl 必须挂在 .se-stage 画布容器上（换算基准＝画面真实像素尺寸）');
  assert.ok(/stageEl\.value\?\.getBoundingClientRect\(\)/.test(ed), '按下时必须取 stageEl 的 getBoundingClientRect（画布当前像素宽高·像素位移÷它＝归一位移）');

  // ③ 交互层模板：每块小窗上盖一个 se-overlay-handle 接指针，拖窗体走 beginBoxDrag(...,'move')
  assert.ok(/class="se-overlay-handle"/.test(ed), '必须有画中画交互层 se-overlay-handle（盖在小窗上接指针·<video> 本体不吃指针）');
  assert.ok(/v-for="ov in activeOverlays"[\s\S]{0,220}class="se-overlay-handle"/.test(ed), '交互层必须 v-for 每块活跃画中画小窗各一个（与预览小窗同一份 activeOverlays·一一对应）');
  assert.ok(/beginBoxDrag\(\$event,\s*ov\.id,\s*'move'\)/.test(ed), '拖窗体必须走 beginBoxDrag($event, ov.id, \'move\')（拖窗体＝移动整框）');
  // 四角把手：各自的缩放方向 nw/ne/sw/se，且只在选中的那块显出来（避免多窗满屏小方块）
  assert.ok(/class="se-oh-corner se-oh-nw"[\s\S]{0,80}beginBoxDrag\(\$event,\s*ov\.id,\s*'nw'\)/.test(ed), '左上角把手 se-oh-nw 必须走 beginBoxDrag(...,\'nw\')（拖左上·右下固定）');
  assert.ok(/class="se-oh-corner se-oh-ne"[\s\S]{0,80}beginBoxDrag\(\$event,\s*ov\.id,\s*'ne'\)/.test(ed), '右上角把手 se-oh-ne 必须走 beginBoxDrag(...,\'ne\')');
  assert.ok(/class="se-oh-corner se-oh-sw"[\s\S]{0,80}beginBoxDrag\(\$event,\s*ov\.id,\s*'sw'\)/.test(ed), '左下角把手 se-oh-sw 必须走 beginBoxDrag(...,\'sw\')');
  assert.ok(/class="se-oh-corner se-oh-se"[\s\S]{0,80}beginBoxDrag\(\$event,\s*ov\.id,\s*'se'\)/.test(ed), '右下角把手 se-oh-se 必须走 beginBoxDrag(...,\'se\')');
  assert.ok(/v-if="ov\.id === selectedClipId"[\s\S]{0,320}se-oh-corner/.test(ed), '四角把手只在选中的小窗显（v-if=ov.id===selectedClipId·多窗时不满屏小方块）');
  // 指针事件必须 .stop（别冒泡到 .se-stage 的 @click=togglePlay·点小窗不该顺手播放/暂停）
  assert.ok(/@pointerdown\.stop="beginBoxDrag/.test(ed), '交互层 pointerdown 必须 .stop（点小窗只拖·不冒泡触发画面播放/暂停）');

  // ④ activeOverlays 要额外给出纯定位样式 boxStyle（交互层与预览小窗共用同一格·位置严丝合缝）
  assert.ok(/activeOverlays\s*=\s*computed[\s\S]{0,1800}boxStyle/.test(ed), 'activeOverlays 必须给出 boxStyle（left/top/width/height 纯定位·交互层盖在预览小窗同一格·所见即所得·2026-07-26 加稳定 key 后放宽窗口）');

  // ⑤ 拖拽状态机四函数俱在
  assert.ok(/function\s+beginBoxDrag\s*\(/.test(ed), '必须有 beginBoxDrag（按下：选中+记录 origBox/画布尺寸+挂 window 监听）');
  assert.ok(/function\s+boxDragResult\s*\(/.test(ed), '必须有 boxDragResult（把一次拖拽换算成新归一框·纯·从 origBox 起算）');
  assert.ok(/function\s+onBoxDragMove\s*\(/.test(ed), '必须有 onBoxDragMove（过程实时预览）');
  assert.ok(/function\s+onBoxDragEnd\s*\(/.test(ed), '必须有 onBoxDragEnd（松手落定）');

  // ⑥ 像素位移→归一位移（按画布尺寸·不写死），move 平移整框、四角固定对角改大小（真几何·不是画个假框糊弄）
  const boxInput = (ed.match(/function boxDragResult\b[\s\S]*?\n}/) || [''])[0];
  assert.ok(/dragBoxResult\([\s\S]*areaW: d\.stageW/.test(boxInput) && /\(clientX - d\.startX\) \/ d\.areaW/.test(ed), '横向位移应按按下时的画布宽度换算');
  assert.ok(/areaH: d\.stageH/.test(boxInput) && /\(clientY - d\.startY\) \/ d\.areaH/.test(ed), '纵向位移应按按下时的画布高度换算');
  assert.ok(/kind === 'move'[\s\S]{0,80}x:\s*o\.x\s*\+\s*dx,\s*y:\s*o\.y\s*\+\s*dy/.test(ed), 'move＝整框平移（x+dx, y+dy·宽高不变）');
  assert.ok(/kind === 'se'[\s\S]{0,60}w = o\.w \+ dx;\s*h = o\.h \+ dy/.test(ed), '拖右下角＝只长宽高（左上角固定·真缩放）');

  // ⑦ 铁律：过程只实时预览（直接换 project.value·不进历史）、松手才 commitFrom 落定（可撤销）——与时间线拖拽同一套
  assert.ok(/onBoxDragMove[\s\S]{0,200}project\.value\s*=\s*setClipBox\(/.test(ed), '拖拽过程必须直接换 project.value=setClipBox(...)（实时预览·从 base 快照重算·不反复进历史）');
  assert.ok(/onBoxDragEnd[\s\S]{0,600}commitFrom\(/.test(ed), '松手必须 commitFrom(改前快照, 新项目)（可撤销·一次拖拽只落一步历史）');
  assert.ok(/onBoxDragEnd[\s\S]{0,600}if\s*\(\s*!changed\s*\)\s*\{\s*project\.value\s*=\s*d\.base/.test(ed), '框没净变化（纯点击/拖回原位）→还原 base、不进历史（点一下只选中·绝不塞空历史）');

  // 共用指针管理器处理拖出画布、丢失捕获和窗口失焦。实际事件顺序由前端 previewPointer.test.ts 复核。
  const events = (ed.match(/export function previewPointer\b[\s\S]*?\n}/) || [''])[0];
  assert.ok(/previewDrag = previewPointer\(window\)/.test(ed) && /startPreviewDrag\(e, d, onBoxDragMove, onBoxDragEnd\)/.test(ed), '画中画移动和落定应由同一个窗口监听器接收');
  assert.ok(/previewDrag\.begin\(e, ev => move\(state, ev\), ev => end\(state, ev\)/.test(ed) && /events\.addEventListener\('pointermove',.*move\(e\).*options\)/.test(events), '移动时只更新当前拖拽的预览');
  assert.ok(/events\.addEventListener\('pointerup', finish, options\)/.test(events) && /controller\.abort\(\)[\s\S]*'pointerup'\) end\(ev\)/.test(events) && /signal: controller\.signal/.test(events), '松手时应清理所有监听并落定，取消时回滚');

  // ⑨ CSS：交互层在字幕/淡入淡出之上(z=4)且吃指针；四角把手 se-oh-corner 就位
  assert.ok(/\.se-overlay-handle\s*\{[\s\S]{0,200}z-index:\s*4/.test(ed), '.se-overlay-handle 必须 z-index:4（压在字幕 z=2 之上·压着字幕也抓得到小窗）');
  assert.ok(/\.se-overlay-handle\s*\{[\s\S]{0,200}pointer-events:\s*auto/.test(ed), '.se-overlay-handle 必须 pointer-events:auto（这层专门吃指针·<video> 本体仍 none）');
  assert.ok(/\.se-oh-corner\s*\{/.test(ed), '必须有四角把手样式 se-oh-corner（可抓的缩放手柄）');
});

test('录屏创作·主视频（底轨）预览里也能像画中画一样直接拖动/缩放 + 拉伸后按 Shift 一键恢复原始比例接线（用户 2026-07-17「竖版放横版录屏·主视频拖不动也无法缩放」+「选中后按 shift 恢复原始尺寸比例」）：底轨把手常驻罩住可视信箱·点画面只选中·Shift 恢复不打扰跳秒', () => {
  // 用户 2026-07-17 实测两条：① 主视频（第一条视频轨）在预览里「拖不动、也无法缩放」，尤其**竖版画布放横版录屏**时——
  //   根因＝原底轨把手要先在时间线选中才出现、且没框时从「铺满画布」起拖会把横版拉伸变形。改法：底轨把手**常驻**（像画中画那样随时可抓），
  //   罩住的是 effectiveClipBox＝按素材原始比例的**居中信箱框**（横版录屏在竖版画布里就罩中间那条·从它起拖默认不变形）；四角缩放把手仍只在选中后冒出。
  //   ② 拖角改过比例后，选中它按 Shift（或点面板「恢复原始比例」）保持中心不动收回原始宽高比。
  //   改前必红：StudioEditor 尚无 baseFitBox/restoreBoxAspect 复用、effectiveClipBox、activeBaseHandle 常驻、restoreSelAspect、面板按钮时本条必红。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 真复用纯核（别在组件里另写一套比例几何）：引入 baseFitBox（原始比例信箱）与 restoreBoxAspect（收回原始比例）
  assert.ok(/\bbaseFitBox\b/.test(ed), '必须从 ../utils/timeline 引入并使用 baseFitBox（新素材/底轨按原始比例居中信箱·单一可信来源）');
  assert.ok(/\brestoreBoxAspect\b/.test(ed), '必须用 restoreBoxAspect（一键恢复原始比例·收口几何只留一处·组件不另写）');

  // ② effectiveClipBox：把手/起拖/属性面板同读「此刻实际占的那只框」——底轨没显式框时用 baseFitBox（原始比例信箱·不是铺满画布）
  assert.ok(/function\s+effectiveClipBox\s*\(/.test(ed), '必须有 effectiveClipBox（某片段此刻实际占的归一框·把手/起拖/面板单一可信来源）');
  assert.ok(/function\s+effectiveClipBox[\s\S]{0,320}isBaseVideoClip[\s\S]{0,160}baseFitBox\(/.test(ed), '底轨没显式框时 effectiveClipBox 必须用 baseFitBox（按原始比例信箱·横版录屏在竖版画布里罩中间那条·默认不拉伸）');

  // ③ 底轨把手「常驻」：activeBaseHandle 只看播放头处底轨有没有活跃片段，**不再要求先选中**（用户：像画中画那样随时可抓拖）
  assert.ok(/const activeBaseHandle = computed/.test(ed), '必须有 activeBaseHandle（底轨主视频的预览拖拽把手）');
  assert.ok(/const activeBaseHandle = computed[\s\S]{0,260}effectiveClipBox\(c\)/.test(ed), 'activeBaseHandle 必须罩在 effectiveClipBox 上（可视信箱框·不是整块画布·竖版放横版也罩得准）');
  // 常驻的铁证：绝不能再用「未选中就 return null」把把手藏起来（那正是用户实测「拖不动」的根因·点预览只剩播放/暂停）
  assert.ok(!/activeBaseHandle = computed[\s\S]{0,320}selectedClipId\.value\s*!==\s*c\.id\)\s*return null/.test(ed), '底轨把手绝不能再用「未选中就 return null」把自己藏起来（那样点预览还是只播放/暂停·用户实测拖不动的根因）');
  assert.ok(/const activeBaseHandle = computed[\s\S]{0,260}selected:\s*selectedClipId\.value === c\.id/.test(ed), 'activeBaseHandle 必须带 selected 标志（据它决定描边＋四角把手显隐·而不是决定把手出现与否）');

  // ④ 模板：底轨把手用 se-overlay-handle.is-base、常驻可拖(move)、点它只选中不连带播放(@click.stop)，四角缩放把手只在选中后显
  assert.ok(/class="se-overlay-handle is-base"/.test(ed), '底轨把手必须是 se-overlay-handle.is-base（复用画中画同一层交互·加 is-base 皮肤）');
  assert.ok(/is-base"[\s\S]{0,220}@pointerdown\.stop="beginBoxDrag\(\$event,\s*activeBaseHandle\.id,\s*'move'\)"/.test(ed), '底轨把手本体必须常驻可拖 beginBoxDrag(...,\'move\')（预览里直接按住主视频就能拖）');
  assert.ok(/is-base"[\s\S]{0,260}@click\.stop/.test(ed), '底轨把手必须 @click.stop（点主视频只选中它·绝不冒泡触发画面播放/暂停）');
  assert.ok(/activeBaseHandle\.selected[\s\S]{0,260}se-oh-corner se-oh-nw[\s\S]{0,120}beginBoxDrag\(\$event,\s*activeBaseHandle\.id,\s*'nw'\)/.test(ed), '底轨四角缩放把手只在选中后显（v-if=activeBaseHandle.selected）·左上走 nw');

  // ⑤ 底轨把手绘制顺序在画中画把手层之前——后写的画中画绘制更靠上，多轨叠加时先抓上层小窗（底轨在最底层不该盖住画中画）
  assert.ok(ed.indexOf('class="se-overlay-handle is-base"') < ed.indexOf('class="se-overlay-handle"'), '底轨把手（is-base）必须写在画中画把手层（se-overlay-handle）之前——后写的画中画绘制更靠上·多轨叠加先抓上层小窗·底轨不盖画中画');

  // ⑥ 起拖起点＝effectiveClipBox（底轨没拖过从「原始比例信箱」起算·默认平移/缩放都不变形）
  assert.ok(/origBox:\s*effectiveClipBox\(loc\.clip\)/.test(ed), 'beginBoxDrag 的 origBox 必须＝effectiveClipBox(loc.clip)（底轨没拖过从原始比例信箱起算·默认不变形）');

  // ⑦ 「一键恢复原始比例」判定＋动作：仅确有拉伸变形(selCanRestoreAspect)才可恢复·收回走 restoreBoxAspect + commit(setClipBox)（可撤销）
  assert.ok(/const selCanRestoreAspect = computed/.test(ed), '必须有 selCanRestoreAspect（选中的画中画/主视频是否被拉伸变形了·据此显按钮/响应 Shift）');
  assert.ok(/selCanRestoreAspect = computed[\s\S]{0,600}Math\.abs\(boxAR \/ matAR - 1\)\s*>\s*0\.01/.test(ed), 'selCanRestoreAspect 必须比框实际观感比例与素材原始比例、偏离＞1% 才算变形（没变形＝不显按钮·Shift 不打扰跳秒）');
  assert.ok(/function\s+restoreSelAspect\s*\(/.test(ed), '必须有 restoreSelAspect（选中后按 Shift/点按钮→收回原始比例）');
  assert.ok(/restoreSelAspect[\s\S]{0,260}restoreBoxAspect\([\s\S]{0,120}commit\(setClipBox\(/.test(ed), 'restoreSelAspect 必须走 restoreBoxAspect 算新框、commit(setClipBox(...)) 落一步（可撤销·写回单一可信来源）');

  // ⑧ 选中后按 Shift 恢复：幂等——只在确有变形(selCanRestoreAspect)时才动，故绝不打扰「Shift＋方向键跳秒」等常规组合；!e.repeat 按住不连发
  assert.ok(/e\.key === 'Shift'[\s\S]{0,120}selCanRestoreAspect\.value[\s\S]{0,60}restoreSelAspect\(\)/.test(ed), '按 Shift 必须只在 selCanRestoreAspect 为真时才 restoreSelAspect（幂等·没变形＝无操作·不打扰 Shift＋方向键跳秒）');
  assert.ok(/e\.key === 'Shift'[\s\S]{0,80}!e\.repeat/.test(ed), '按 Shift 恢复必须 !e.repeat（按住不连发·只在按下那一下触发一次）');

  // ⑨ 属性面板「恢复原始比例」按钮：仅变形时显、点它走 restoreSelAspect（与 Shift 同一入口）
  assert.ok(/v-if="selCanRestoreAspect"[\s\S]{0,220}class="se-box-restore"[\s\S]{0,160}@click="restoreSelAspect"/.test(ed), '属性面板必须有「恢复原始比例」按钮·仅 selCanRestoreAspect 为真时显、点它走 restoreSelAspect（与 Shift 同一入口）');

  // ⑩ 属性面板数值 selBox 与写回 applyBox 同读 effectiveClipBox（底轨没拖过时面板数字＝信箱框·与画面把手所见严丝合缝·不再 100/100 铺满却画面只占中间那条的错位）
  assert.ok(/selBox = computed[\s\S]{0,160}effectiveClipBox\(selectedClip\.value\)/.test(ed), '属性面板 selBox 必须读 effectiveClipBox（底轨没拖过＝信箱框数值·与画面把手所见一致）');
  assert.ok(/function\s+applyBox[\s\S]{0,200}effectiveClipBox\(c\)/.test(ed), 'applyBox 必须以 effectiveClipBox 为基准合并改动（首次改任一维即从信箱框起改·不会突然全屏拉伸）');
});

test('录屏创作·桌面与摄像头录成两条独立视频轨（用户 2026-07-16「叠加/画中画」第4件·录屏时把电脑桌面和摄像头分别录制成两个视频轨道）：录制编排纯函数 planRecording + 双录制器接线 + 摄像头作第二叠加轨进剪辑器', async () => {
  // 用户第 4 件需求的最后一块：录屏时不再把摄像头烧进桌面画面的圆形小窗（那是不可逆的），
  //   而是同时开**两台**录制器——桌面一台、摄像头一台，各自成片、各带原声，进剪辑器即「桌面底轨 + 摄像头画中画叠加轨」，
  //   可拖动改位/拖四角缩放（REQ 4e）、导出各带原声合成画中画（REQ 4d）。整条链子全复用已落地的叠加轨机制，不另造一套。
  //   改前必红：recplan.ts 尚无 planRecording、StudioPanel 尚未双录制器、StudioEditor 尚未把摄像头当第二轨时，本条必红。
  const R = await import('../../frontend/src/utils/recplan.js');
  const T = await import('../../frontend/src/utils/timeline.js');

  // —— ① planRecording 纯函数：决策要不要双轨、双轨时每台各录哪路声音 ——
  // 没勾摄像头→单轨（两路声音字段恒 none·调用方走原单轨逻辑不参考它们）
  assert.deepStrictEqual(R.planRecording({ cam: false, mic: true, sysAudio: true, hasCamVideo: false }),
    { dual: false, desktopAudio: 'none', cameraAudio: 'none' }, '没勾摄像头→单轨录屏（原路径·零回归）');
  // 勾了摄像头但视频没拿到（getUserMedia 失败/无 video 轨）→仍单轨，绝不空开第二台
  assert.deepStrictEqual(R.planRecording({ cam: true, mic: true, sysAudio: true, hasCamVideo: false }),
    { dual: false, desktopAudio: 'none', cameraAudio: 'none' }, '勾了摄像头但视频没拿到→退单轨录屏（绝不空开第二台录制器）');
  // 勾了摄像头且视频拿到 + 系统声 + 麦克风→双轨，桌面录系统声、摄像头录麦克风（声音分家·各留各轨）
  assert.deepStrictEqual(R.planRecording({ cam: true, mic: true, sysAudio: true, hasCamVideo: true }),
    { dual: true, desktopAudio: 'system', cameraAudio: 'mic' }, '双轨：桌面这台录系统声、摄像头这台录麦克风（各带原声·导出再合成）');
  // 双轨但两种声音都没勾→两台都不录声（都 none）
  assert.deepStrictEqual(R.planRecording({ cam: true, mic: false, sysAudio: false, hasCamVideo: true }),
    { dual: true, desktopAudio: 'none', cameraAudio: 'none' }, '双轨但都没勾声音→两台都不录声');
  // 双轨·只勾系统声→只桌面这台有声
  assert.deepStrictEqual(R.planRecording({ cam: true, mic: false, sysAudio: true, hasCamVideo: true }),
    { dual: true, desktopAudio: 'system', cameraAudio: 'none' }, '双轨·只勾系统声→只桌面这台录声');
  // 双轨·只勾麦克风→只摄像头这台有声
  assert.deepStrictEqual(R.planRecording({ cam: true, mic: true, sysAudio: false, hasCamVideo: true }),
    { dual: true, desktopAudio: 'none', cameraAudio: 'mic' }, '双轨·只勾麦克风→只摄像头这台录声');

  // —— ② F1：摄像头作「第二条视频轨（叠加层）」的成片结构，正是已落地的画中画合成（camera=overlay）——
  //   按 StudioEditor.buildProject 双轨时的建法搭一遍：底轨 rec-0（桌面铺满）+ 第二视频轨 rec-cam（缺省右上角小窗），
  //   过 timelineExportPlanComposite 必得「底轨段 + 摄像头作 source=1 的叠加层·DEFAULT_PIP_BOX 缺省框」——摄像头就是画中画，零新导出代码。
  let p = T.createProject(1280, 720);
  const base = T.addTrack(p, 'video'); p = base.project;                                    // 第一条视频轨＝桌面底轨
  p = T.addClip(p, base.trackId, { id: 'clip-0', materialId: 'rec-0', start: 0, duration: 20, inPoint: 0 });
  const camT = T.addTrack(p, 'video'); p = camT.project;                                    // 第二条视频轨＝摄像头叠加层
  p = T.addClip(p, camT.trackId, { id: 'clip-cam', materialId: 'rec-cam', start: 0, duration: 20, inPoint: 0, box: { ...T.DEFAULT_PIP_BOX } });
  const comp = T.timelineExportPlanComposite(p);
  assert.deepStrictEqual(comp.materialIds, ['rec-0', 'rec-cam'], '两条轨两素材：桌面 rec-0 先登记(底轨)·摄像头 rec-cam 后登记');
  assert.deepStrictEqual(comp.segments, [[0, 0, 20]], '底轨段＝桌面 rec-0 顺拼[[0,0,20]]');
  assert.strictEqual(comp.overlays.length, 1, '摄像头这条＝一层画中画叠加');
  assert.strictEqual(comp.overlays[0].source, 1, '摄像头叠加层的素材序号＝1（rec-cam·叠在底轨之上）');
  assert.deepStrictEqual({ x: comp.overlays[0].x, y: comp.overlays[0].y, w: comp.overlays[0].w, h: comp.overlays[0].h },
    T.DEFAULT_PIP_BOX, '摄像头缺省框＝DEFAULT_PIP_BOX（右上角小窗·进剪辑器即可拖动/缩放）');

  // —— ③ StudioEditor.vue 源码契约：摄像头经 camera-* 进来，被建成第二条视频轨（叠加层），并作库里一条素材「摄像头」——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 摄像头一组可选 props（url/宽/高/时长/有无声）
  assert.ok(/cameraUrl\?:\s*string;/.test(ed), 'StudioEditor 必须收可选 cameraUrl（双轨录制才有值·空＝无摄像头轨·单轨零回归）');
  assert.ok(/cameraDuration\?:\s*number;/.test(ed) && /cameraHasAudio\?:\s*boolean;/.test(ed), 'StudioEditor 必须收 cameraDuration/cameraHasAudio（片段长度与有无声的口径）');
  // materials 计算里，摄像头作库里一条真素材（id=rec-cam·名「摄像头」·kind=video·url=props.cameraUrl）
  assert.ok(/props\.cameraUrl\s*\n?\s*\?\s*\[\{[\s\S]{0,200}id:\s*'rec-cam'[\s\S]{0,120}name:\s*'摄像头'/.test(ed), '摄像头必须作库里一条素材 rec-cam「摄像头」（预览解析地址叠小窗·导出取字节合成·材面板照列）');
  // buildProject 里，有摄像头就再铺第二条视频轨；出厂默认框＝上方居中像素正方（pipTopCenterBox）+ 圆形 + 玻璃边框
  //   （用户 2026-07-21「摄像头录制的视频默认圆形和玻璃边框并且在上方居中」——取代旧 pipDefaultBox 右上角缺省·人像仍绝不压扁：圆形无手动裁时自动居中方形裁）
  assert.ok(/if\s*\(props\.cameraUrl\)\s*\{[\s\S]{0,400}addTrack\(p,\s*'video'\)/.test(ed), 'buildProject 有摄像头必须再 addTrack(p,\'video\')＝第二条视频轨（叠加层）');
  assert.ok(/if\s*\(props\.cameraUrl\)\s*\{[\s\S]{0,500}materialId:\s*'rec-cam'[\s\S]{0,200}pipTopCenterBox\(p\.canvas\.width, p\.canvas\.height\)/.test(ed), '摄像头片段必须 materialId=rec-cam 且出厂挂 pipTopCenterBox（上方居中像素正方·配圆形才是正圆）·进来即可拖动/缩放');

  // —— ④ StudioPanel.vue 源码契约：双录制器接线（planRecording 分流·两台各录各的·协调收尾·摄像头进剪辑器）——
  const sp = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // 复用纯核决策（别在组件里另写一套判断）
  assert.ok(/import\s*\{\s*planRecording\s*\}\s*from\s*'\.\.\/utils\/recplan'/.test(sp), 'StudioPanel 必须从 ../utils/recplan 引入 planRecording（要不要双轨的单一可信来源）');
  assert.ok(/const\s+plan\s*=\s*planRecording\(\{[\s\S]{0,140}hasCamVideo\s*\}\)/.test(sp), 'startRecord 必须用 planRecording(...) 决策本次编排（含摄像头视频是否真拿到 hasCamVideo）');
  assert.ok(/if\s*\(plan\.dual\)\s*\{/.test(sp), '必须据 plan.dual 分流：双轨走双录制器、否则走原单轨路（零回归）');
  // 双轨＝两台 MediaRecorder，桌面一台、摄像头一台
  assert.ok(/mediaRec\s*=\s*new MediaRecorder\(dStream,/.test(sp), '桌面这台 MediaRecorder 录 dStream（屏幕视频+系统声）');
  assert.ok(/camRec\s*=\s*new MediaRecorder\(cStream,/.test(sp), '摄像头这台 MediaRecorder（camRec）录 cStream（摄像头视频+麦克风）——两条真正独立的轨');
  // 声音分家：桌面录系统声、摄像头录麦克风（按 plan 决策取轨）
  assert.ok(/plan\.desktopAudio === 'system'\s*\?\s*recStream\.getAudioTracks\(\)\[0\]/.test(sp), '桌面这台按 plan.desktopAudio 取系统声轨（勾了才有）');
  assert.ok(/plan\.cameraAudio === 'mic'\s*\?\s*cam\.getAudioTracks\(\)\[0\]/.test(sp), '摄像头这台按 plan.cameraAudio 取麦克风轨（麦克风随摄像头一次授权拿在 camStream 里）');
  // 两台各挂收尾，收尾靠 recPending 计数（两台都停才进剪辑器·防少停一台把另一台的轨掐了）
  assert.ok(/mediaRec\.onstop\s*=\s*onRecStop/.test(sp) && /camRec\.onstop\s*=\s*onCamRecStop/.test(sp), '两台各挂收尾：桌面 onRecStop、摄像头 onCamRecStop');
  assert.ok(/recPending\s*=\s*2;/.test(sp) && /recPending\s*=\s*1;/.test(sp), '待收尾录制器计数：双轨=2、单轨=1');
  assert.ok(/function\s+maybeFinalizeRecording\s*\(\s*\)\s*\{\s*\n\s*if\s*\(recPending > 0\)\s*return;/.test(sp), 'maybeFinalizeRecording 必须 recPending 归零才收官（两台都停才停轨/进剪辑器/存库）');
  assert.ok(/mediaRec\.start\(1000\);\s*\n\s*camRec\.start\(1000\);/.test(sp), '双轨两台一起 start（同起）');
  // 暂停/继续/停止都要带上摄像头这台（两段保持同步）
  assert.ok(/camRec && camRec\.state === 'recording'[\s\S]{0,40}camRec\.pause\(\)/.test(sp), '暂停必须连摄像头这台一起 pause（两段同步·空档都不录）');
  assert.ok(/camRec && camRec\.state === 'paused'[\s\S]{0,40}camRec\.resume\(\)/.test(sp), '继续必须连摄像头这台一起 resume');
  assert.ok(/function\s+stopRecord[\s\S]{0,160}camRec && camRec\.state !== 'inactive'[\s\S]{0,40}camRec\.stop\(\)/.test(sp), '停止必须连摄像头这台一起 stop（触发 onCamRecStop 收尾）');
  // 摄像头这段经 camera-* 灌进剪辑器（recDual 才灌·单轨全置空）
  assert.ok(/editorCamUrl\.value\s*=\s*recDual\s*\?\s*camRecUrl\.value\s*:\s*''/.test(sp), 'enterEditor 必须把摄像头 URL 经 editorCamUrl 带进剪辑器（recDual 才带·单轨置空零回归）');
  assert.ok(/:camera-url="editorCamUrl"/.test(sp) && /:camera-duration="editorDurSec"/.test(sp) && /:camera-has-audio="editorCamHadAudio"/.test(sp), '<StudioEditor> 必须绑定 camera-*（把摄像头那段作第二轨喂进剪辑器·与桌面同时长）');
  // 两段都是真录到的东西·都留底：双轨时摄像头那段也自动存进录像库
  assert.ok(/studioSaveRecording\(camBlob,\s*'摄像头录制'/.test(sp), '双轨时摄像头那段也存进录像库（命名「摄像头录制」·两段都留底别丢）');
  // 5g 从根上不做不可逆的事：烧死摄像头的老合成路（buildCompositeVideoTrack）必须删净·不留死代码
  assert.ok(!/buildCompositeVideoTrack/.test(sp), '不可逆地把摄像头烧进画面的老合成路 buildCompositeVideoTrack 必须删净（改双轨后它是死代码·同一逻辑只留一处）');
  assert.ok(!/stopComposite|compRaf|compEls/.test(sp), '老合成用的 stopComposite/compRaf/compEls 也一并删净（不留残件）');
});

test('录屏创作·导入素材+拖到轨道（用户 2026-07-16「素材面板增加素材·拖动到轨道上」）：轨尾落点纯函数 trackEndTime + 剪辑器导入/拖放/顺次追加接线', async () => {
  // 用户第 4 件需求的第一个「看得见」的落地：素材面板能导入本机视频、拖到时间线即在主视频轨末尾顺次接上一段（多素材/画中画的地基）。
  //   ① 纯函数 trackEndTime：把新素材「顺次拼接」到某条轨末尾的落点＝该轨现有片段的最远末端（各轨独立算·空轨为 0），绝不与本轨已有片段重叠。
  //   ② 剪辑器接线：导入素材（文件选择框→读真实分辨率/时长登记进库·音轨未知不瞎报）+ 素材卡可拖 + 时间线是落区 + 落下走同一处 appendMaterialToTimeline（顺次追加·可撤销）。
  //   改前必红：timeline.ts 尚无 trackEndTime、剪辑器尚无导入/拖放/追加这套时，本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // —— ① trackEndTime 纯函数 ——
  let r = T.addTrack(T.createProject(1280, 720), 'video');
  assert.strictEqual(T.trackEndTime(r.project, r.trackId), 0, '空轨→末端 0（新素材从 0 起放）');
  let p = T.addClip(r.project, r.trackId, { id: 'a', materialId: 'm', start: 0, duration: 8, inPoint: 0 });
  assert.strictEqual(T.trackEndTime(p, r.trackId), 8, '一段[0,8]→末端 8（下一段从 8 起顺次接上·不重叠）');
  p = T.addClip(p, r.trackId, { id: 'b', materialId: 'm', start: 8, duration: 5, inPoint: 0 });
  assert.strictEqual(T.trackEndTime(p, r.trackId), 13, '再接[8,13]→末端 13');
  assert.strictEqual(T.trackEndTime(p, 'no-such-track'), 0, '查无此轨→0（绝不抛）');
  // 各轨独立：另一条轨的片段不抬高本轨末端（字幕/别的轨互不干扰）
  const st = T.addTrack(p, 'text'); let p2 = st.project;
  p2 = T.addClip(p2, st.trackId, { id: 't', materialId: 'sub', start: 100, duration: 3, inPoint: 0 });
  assert.strictEqual(T.trackEndTime(p2, r.trackId), 13, '别的轨有远处片段·本视频轨末端仍是 13（各轨独立算）');
  assert.strictEqual(T.trackEndTime(p2, st.trackId), 103, '字幕轨自己的末端 103（互不干扰）');

  // —— ② 剪辑器接线（读源码断言，改前必红）——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 用到纯核（同一逻辑只留一处·不在剪辑器里另造）
  assert.ok(/\btrackEndTime\b/.test(ed) && /\baddMaterialToList\b/.test(ed) && /\bfindMaterialById\b/.test(ed), '必须复用 timeline 纯核 trackEndTime/addMaterialToList/findMaterialById（不另造一套）');
  // 导入素材：按钮 + 隐藏文件选择框 + 选中回调 + 元数据探测
  assert.ok(/导入素材/.test(ed), '素材面板要有「导入素材」按钮');
  assert.ok(/function\s+pickMaterialFile\s*\(/.test(ed) && /materialFileInput\.value\?\.click\(\)/.test(ed), 'pickMaterialFile 必须代为唤起隐藏的文件选择框');
  // —— 用户 2026-07-18：不论什么图片/音频/视频格式都要能导入、都要能识别 ——
  //   ① 文件选择框 accept 三类通配符齐全（video/* + image/* + audio/*），且 multiple 可一次多选、@change 接 onMaterialFilePicked。
  assert.ok(/type="file"[\s\S]{0,120}accept="[^"]*video\/\*[^"]*image\/\*[^"]*audio\/\*[^"]*"[\s\S]{0,400}multiple[\s\S]{0,80}@change="onMaterialFilePicked"/.test(ed),
    '导入素材的 <input type=file> 必须 accept 视频+图片+音频三类通配符（用户 2026-07-18：不论什么格式都要能导入）、且 multiple 可多选、接 onMaterialFilePicked');
  //   ② 粗判纯逻辑 classifyMediaFile 已提取到 utils/timeline（单一可信来源·可离线执行门禁）；此处只断言剪辑器从那儿引入、不再本地各写一套。真正「各种格式认得对」由下面独立门禁真执行 classifyMediaFile 验证（不再只扫文本）。
  const tlImport = [...ed.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*['"]\.(\.\/utils)?\/timeline['"]/g)].map((m) => m[1]).join('\n'); // 2026-08-24 探真身族拆 studiometa——import 可能在 StudioEditor（'../utils/timeline'）或 studiometa（'./timeline'）；matchAll 全块都搜（别只认第一块）
  assert.ok(/\bclassifyMediaFile\b/.test(tlImport),
    'classifyMediaFile 必须从 ../utils/timeline 引入（粗判类型的单一可信来源·不在 StudioEditor 内再定义一份）');
  assert.ok(!/function\s+classifyMediaFile\b/.test(ed),
    'StudioEditor 内不得再本地定义 classifyMediaFile（已提取到 timeline·DRY·同一逻辑只留一处）');
  //   ③ 探真身 detectMediaKindAndMeta：图片探像素宽高＝图片；<video> 探到画面＝视频、只探到时长(无宽高)＝音频；都探不到再回退试另一路，实在不行按粗判登记（诚实：至少能导入·不谎报尺寸）。
  assert.ok(/async\s+function\s+detectMediaKindAndMeta\s*\([\s\S]{0,1400}kind:\s*'audio'[\s\S]{0,400}dur/.test(ed),
    'detectMediaKindAndMeta 必须能把「有时长但无画面宽高」的文件识别成音频（音频没有画面·靠时长认出来·用户 2026-07-18：音频要能识别）');
  //   ④ 选中回调 onMaterialFilePicked：逐个文件探真身、按识别出的 kind 登记（不再一律当视频）。
  assert.ok(/async\s+function\s+onMaterialFilePicked\s*\([\s\S]{0,600}Array\.from\(input\.files\)[\s\S]{0,900}detectMediaKindAndMeta\([\s\S]{0,300}kind:\s*meta\.kind/.test(ed),
    'onMaterialFilePicked 必须逐个文件走 detectMediaKindAndMeta、按识别出的 kind 登记（图片/音频/视频各归各·不再硬编码 kind:"video"）');
  //   ⑤ 素材卡：音频无画面→显音乐图标不塞 <video>（音频进 <video> 只会黑一块）；音频没有画中画钮（叠不成 PiP）。
  assert.ok(/m\.kind\s*===\s*'audio'[\s\S]{0,200}se-material-noimg/.test(ed),
    '音频素材卡必须显音乐图标（se-material-noimg）而不是塞 <video>（音频没画面·塞 video 只会黑一块）');
  assert.ok(/class="se-material-pip"[\s\S]{0,10}@click[\s\S]{0,200}画中画/.test(ed) && /v-if="m\.kind\s*!==\s*'audio'"[\s\S]{0,120}se-material-pip/.test(ed),
    '音频素材卡不显示「画中画」钮（音频叠不成画中画·PiP 只对有画面的视频/图片给）');
  //   ⑤b 图片缩略图浏览器解不了（HEIC/HEIF 等浏览器不带解码器的格式）→ <img> @error 退优雅占位（se-material-noimg），不摆浏览器裂图；且如实提示「这类格式预览/导出都可能不认·建议先转 JPG/PNG」（用户 2026-07-18：诚实·绝不假装能用）。
  assert.ok(/@error="markThumbUndrawable\(m\.id\)"/.test(ed) && /function\s+markThumbUndrawable\s*\(/.test(ed),
    '图片缩略图 <img> 必须挂 @error→markThumbUndrawable（浏览器解不了的图片格式如 HEIC 不显裂图·而是记下它换占位）');
  assert.ok(/!thumbUndrawable\(m\.id\)/.test(ed) && /v-else-if="m\.url && m\.kind === 'image'"[\s\S]{0,120}se-material-noimg/.test(ed),
    '浏览器解不了的图片要退到占位图标（se-material-noimg），绝不给用户看浏览器裂图（用户：诚实·占位处如实提示建议转 JPG/PNG）');
  assert.ok(/建议先?转成?\s*JPG\/PNG/.test(ed),
    '占位处必须给诚实出路（建议先转成 JPG/PNG 再导入）·绝不谎称「导出成片时正常」（HEIC 这类格式导出引擎也未必能解·不假装能用）');
  //   ⑥ 音频误点画中画也不崩：appendMaterialAsOverlay 见 audio → 转落音频轨（同一逻辑只留一处）。
  assert.ok(/function\s+appendMaterialAsOverlay\s*\([\s\S]{0,200}m\.kind\s*===\s*'audio'[\s\S]{0,120}appendMaterialToTimeline\(/.test(ed),
    'appendMaterialAsOverlay 见音频必须转 appendMaterialToTimeline 落音频轨（音频没画面·叠不成画中画·绝不产叠在虚空的音频）');
  assert.ok(/function\s+probeVideoMeta\s*\(/.test(ed) && /videoWidth/.test(ed) && /durationchange/.test(ed), 'probeVideoMeta 必须真读本机视频的真实分辨率/时长（WebM 报 Infinity 时催末尾），不瞎凑');
  assert.ok(/URL\.createObjectURL\(/.test(ed) && /addMaterialToList\(\s*addedMaterials\.value/.test(ed), '选好文件→建对象地址→addMaterialToList 登记进素材库');
  // 诚实：本机文件音轨未知一律记 undefined，绝不瞎报有/无声
  assert.ok(/hasAudio:\s*undefined/.test(ed), '导入素材的音轨在元数据阶段无法可靠判定→记 undefined（未知），绝不瞎报有声/无声');
  // 素材卡可拖 + 落区在时间线
  assert.ok(/draggable="true"/.test(ed) && /@dragstart="onMaterialDragStart/.test(ed), '素材卡必须可拖（draggable + dragstart 记下拖的是哪条素材）');
  assert.ok(/@dragover="onTrackDragOver"/.test(ed) && /@drop="onTrackDrop"/.test(ed), '时间线（se-tracks）必须是素材落区（dragover 放行 + drop 接住）');
  assert.ok(/function\s+onTrackDragOver\s*\([\s\S]{0,200}preventDefault\(\)/.test(ed), 'onTrackDragOver 必须 preventDefault（否则浏览器不触发 drop）');
  // 拖放与「＋」按钮走同一处顺次追加·可撤销
  assert.ok(/appendMaterialToTimeline\(/.test(ed), '拖放/＋按钮都要调 appendMaterialToTimeline（同一逻辑只留一处）');
  // 抽整段函数体来断言（非贪婪停在首个顶格 \n}·正好圈住整函数体）——不用「字节距离{0,N}」硬扛·函数体一长（图片转派前导句）就误红
  const appendFn2 = (ed.match(/function\s+appendMaterialToTimeline\s*\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/trackEndTime\(/.test(appendFn2), 'appendMaterialToTimeline 必须按 trackEndTime 求落点（顺次接到轨尾·不重叠）');
  assert.ok(/addClip\([\s\S]{0,200}commit\(/.test(appendFn2), 'appendMaterialToTimeline 必须经 addClip 落新片段并 commit（可撤销·走编辑唯一出口）');
  assert.ok(/@click\.stop="appendMaterialToTimeline\(m\.id\)"/.test(ed), '素材卡右下角「＋」小钮＝不拖也能接到时间线末尾（触摸/不便拖时的诚实兜底）');
  // 诚实预览：引用别条素材的片段·换 src 后重新对帧（预览与导出各取各素材一致·绝不糊旧脸冒充）
  assert.ok(/watch\(\s*previewMaterialUrl\b/.test(ed), '预览素材地址一变→监听重载完成后 syncPreview 对帧（多素材预览所见即所得·与导出一致）');
  // 卫生：退出时回收导入建的对象地址
  assert.ok(/revokeObjectURL\(/.test(ed), '退出剪辑器时回收导入素材建的 blob: 地址（杜绝内存泄漏）');
});

test('录屏创作·导入素材·各种格式都认得对（用户 2026-07-18「不论什么格式都要能识别」·真跑 classifyMediaFile 喂一堆刁钻格式断言分类正确·不再只扫文本）', async () => {
  // 用户亲测过「导入的时候会无法识别」——根因是很多容器/图片/音频格式（.mkv/.rmvb/.heic/.flac 等）浏览器给不出 MIME。
  //   修法＝先看 MIME、缺了退扩展名。这条门禁把那次修复「焊成真跑过的攻击样本」：真执行 classifyMediaFile，喂一整排常缺 MIME 的格式，断言认得对；将来谁把名单改瘦/把 MIME 优先改坏，这里立刻红灯（而不是等用户又当测试员）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const cf = T.classifyMediaFile;

  // —— ① MIME 在场时以 MIME 为准（连扩展名都不用看）——
  assert.strictEqual(cf({ name: 'x', type: 'image/png' }), 'image', 'MIME=image/* → 图片');
  assert.strictEqual(cf({ name: 'x', type: 'audio/mpeg' }), 'audio', 'MIME=audio/* → 音频');
  assert.strictEqual(cf({ name: 'x', type: 'video/mp4' }), 'video', 'MIME=video/* → 视频');
  assert.strictEqual(cf({ name: 'x', type: 'IMAGE/PNG' }), 'image', 'MIME 大小写不敏感（IMAGE/PNG 也认）');
  // MIME 优先于扩展名：名字骗人（.mp4）但 MIME 说是图片 → 以 MIME 为准（浏览器已探明真身·别被文件名带偏）
  assert.strictEqual(cf({ name: 'poster.mp4', type: 'image/webp' }), 'image', 'MIME 优先于扩展名：MIME 说图片就按图片（不被 .mp4 名字带偏）');

  // —— ② 缺 MIME（真实痛点）→ 退回扩展名，一堆常缺 MIME 的格式都要认得 ——
  //   图片：heic/heif（苹果）、avif、jfif、apng、tif/tiff、bmp、svg、ico、webp、gif…
  for (const [name, want] of [
    ['a.heic', 'image'], ['a.heif', 'image'], ['a.avif', 'image'], ['a.jfif', 'image'],
    ['a.apng', 'image'], ['a.tif', 'image'], ['a.tiff', 'image'], ['a.bmp', 'image'],
    ['a.svg', 'image'], ['a.ico', 'image'], ['a.webp', 'image'], ['a.gif', 'image'],
    // 视频：mkv/rmvb/rm（常缺 MIME）、mov、flv、wmv、m4v、ts/mts/m2ts、3gp、vob、f4v、divx、mpg…
    ['a.mkv', 'video'], ['a.rmvb', 'video'], ['a.rm', 'video'], ['a.mov', 'video'],
    ['a.flv', 'video'], ['a.wmv', 'video'], ['a.m4v', 'video'], ['a.ts', 'video'],
    ['a.mts', 'video'], ['a.m2ts', 'video'], ['a.3gp', 'video'], ['a.3g2', 'video'],
    ['a.vob', 'video'], ['a.f4v', 'video'], ['a.divx', 'video'], ['a.mpg', 'video'], ['a.mpeg', 'video'],
    // 音频：flac/ape/opus（常缺 MIME）、m4a、wma、aiff/aif、amr、ogg/oga、weba、ac3、mid/midi…
    ['a.flac', 'audio'], ['a.ape', 'audio'], ['a.opus', 'audio'], ['a.m4a', 'audio'],
    ['a.wma', 'audio'], ['a.aiff', 'audio'], ['a.aif', 'audio'], ['a.amr', 'audio'],
    ['a.ogg', 'audio'], ['a.oga', 'audio'], ['a.weba', 'audio'], ['a.ac3', 'audio'],
    ['a.mid', 'audio'], ['a.midi', 'audio'], ['a.wav', 'audio'], ['a.aac', 'audio'],
  ] as [string, string][]) {
    assert.strictEqual(cf({ name }), want, `扩展名兜底：${name} → ${want}（常缺 MIME 的格式必须靠扩展名认出来）`);
    // 带空 MIME（浏览器常给空串而非 undefined）也一样走扩展名
    assert.strictEqual(cf({ name, type: '' }), want, `空 MIME 也退扩展名：${name} → ${want}`);
  }

  // —— ③ 扩展名大小写、带路径/多点文件名都要稳 ——
  assert.strictEqual(cf({ name: 'HOLIDAY.MKV' }), 'video', '扩展名大小写不敏感（.MKV 也认）');
  assert.strictEqual(cf({ name: 'my.video.final.RMVB' }), 'video', '多点文件名只看最后一段扩展名');
  assert.strictEqual(cf({ name: '相册.2024.假日.HEIC' }), 'image', '中文名 + 大写扩展名照样认');

  // —— ④ 认不出就老实说 unknown（交给后续真身探测兜底·绝不瞎认成视频）——
  assert.strictEqual(cf({ name: 'readme.txt' }), 'unknown', '非媒体扩展名 → unknown（不硬当视频）');
  assert.strictEqual(cf({ name: 'noext' }), 'unknown', '没有扩展名且无 MIME → unknown');
  assert.strictEqual(cf({ name: 'data.bin', type: '' }), 'unknown', '未知二进制 → unknown（诚实·交给探测兜底）');
});

test('录屏创作·时间线·片段效果层（主流剪辑式非破坏叠加编辑）clipEffects/setClipEffect/removeClipEffect/toggleClipEffect/effectLabel：叠不同效果·同类型至多一层·纯不可变·摘光去字段·导出段随行', async () => {
  // 用户需求：快捷处理不再点一下吐一个成品文件，而是作为「效果层」挂到时间线片段上——可叠加多个不同功能、随时删、最后统一导出一次性烧进。
  //   这里钉死效果层地基的纯函数：挂/删/开关/读/显示名 + 导出段把每段效果链随行带出。全是纯不可变（撑撤销/重做的整份快照）。改前必红：timeline.ts 尚无这些函数时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');
  const mk = () => {
    const r = T.addTrack(T.createProject(1280, 720), 'video');
    return T.addClip(r.project, r.trackId, { id: 'c1', materialId: 'm', start: 0, duration: 8, inPoint: 0 });
  };

  // —— clipEffects / hasClipEffect：没挂过＝空数组、false（向后兼容旧工程无 effects 字段）——
  const p0 = mk();
  assert.deepStrictEqual(T.clipEffects(p0.tracks[0].clips[0]), [], '没挂过效果→空数组');
  assert.strictEqual(T.hasClipEffect(p0.tracks[0].clips[0], 'mute'), false, '没挂过→hasClipEffect false');

  // —— setClipEffect：挂上无参效果 mute；纯不可变（原项目分毫未变）——
  const p1 = T.setClipEffect(p0, 'c1', 'mute');
  assert.deepStrictEqual(T.clipEffects(p1.tracks[0].clips[0]), [{ type: 'mute' }], '挂上 mute→效果链 [{type:mute}]（无参不带 params）');
  assert.strictEqual(T.hasClipEffect(p1.tracks[0].clips[0], 'mute'), true, '挂上后 hasClipEffect true');
  assert.deepStrictEqual(T.clipEffects(p0.tracks[0].clips[0]), [], 'setClipEffect 不 mutate 原项目（p0 仍空）');

  // —— 叠不同效果：追加到末尾·保序 ——
  const p2 = T.setClipEffect(p1, 'c1', 'sharpen');
  assert.deepStrictEqual(T.clipEffects(p2.tracks[0].clips[0]).map((e: any) => e.type), ['mute', 'sharpen'], '叠不同效果→按挂上顺序追加 [mute, sharpen]');

  // —— 带参 speed{rate}·同类型 upsert 原位替换参数（不重排·不新增一层）——
  const p3 = T.setClipEffect(p2, 'c1', 'speed', { rate: 2 });
  assert.deepStrictEqual(T.clipEffects(p3.tracks[0].clips[0]).map((e: any) => e.type), ['mute', 'sharpen', 'speed'], '挂 speed→追加第三层');
  const p4 = T.setClipEffect(p3, 'c1', 'speed', { rate: 4 });
  assert.deepStrictEqual(T.clipEffects(p4.tracks[0].clips[0]).map((e: any) => e.type), ['mute', 'sharpen', 'speed'], '再挂 speed→同类型至多一层·不新增（仍三层）');
  assert.deepStrictEqual(T.clipEffects(p4.tracks[0].clips[0])[2], { type: 'speed', params: { rate: 4 } }, '同类型 upsert→原位替换参数 rate 2→4·保持在第三位');

  // —— removeClipEffect：摘掉中间一层·其余保序；摘光→连 effects 字段一起去掉（不留 effects:[]）——
  const p5 = T.removeClipEffect(p4, 'c1', 'sharpen');
  assert.deepStrictEqual(T.clipEffects(p5.tracks[0].clips[0]).map((e: any) => e.type), ['mute', 'speed'], '摘掉 sharpen→[mute, speed] 保序');
  let p6 = T.removeClipEffect(p5, 'c1', 'mute');
  p6 = T.removeClipEffect(p6, 'c1', 'speed');
  assert.deepStrictEqual(T.clipEffects(p6.tracks[0].clips[0]), [], '摘光→空数组');
  assert.strictEqual('effects' in p6.tracks[0].clips[0], false, '摘光后连 effects 字段一起去掉（保持旧工程 JSON 口径）');

  // —— toggleClipEffect：没挂＝挂上·已挂＝摘掉 ——
  const t1 = T.toggleClipEffect(p0, 'c1', 'vertical');
  assert.strictEqual(T.hasClipEffect(t1.tracks[0].clips[0], 'vertical'), true, 'toggle 没挂→挂上');
  const t2 = T.toggleClipEffect(t1, 'c1', 'vertical');
  assert.strictEqual(T.hasClipEffect(t2.tracks[0].clips[0], 'vertical'), false, 'toggle 已挂→摘掉');

  // —— 找不到片段：原样返回同引用（绝不抛）——
  assert.strictEqual(T.setClipEffect(p0, '不存在', 'mute'), p0, 'setClipEffect 找不到片段→原样返回同引用');
  assert.strictEqual(T.removeClipEffect(p0, '不存在', 'mute'), p0, 'removeClipEffect 找不到→原样返回同引用');

  // —— effectLabel：变速带倍率·其余中文名 ——
  assert.strictEqual(T.effectLabel({ type: 'speed', params: { rate: 2 } }), '变速 2×', 'speed 带倍率→「变速 2×」');
  assert.strictEqual(T.effectLabel({ type: 'mute' }), '去掉声音', 'mute→「去掉声音」');
  assert.strictEqual(T.effectLabel({ type: 'sharpen' }), '锐化增清', 'sharpen→「锐化增清」');

  // —— 导出段随行：挂了效果的段带 effects·没挂的段形状与 v1 一模一样（既有契约断言不破）——
  assert.deepStrictEqual(T.timelineExportSegments(p0), [{ start: 0, end: 8 }], '没挂效果→导出段就是 {start,end}（无 effects 字段·与 v1 形状一致）');
  const withEff = T.setClipEffect(p0, 'c1', 'mute');
  assert.deepStrictEqual(T.timelineExportSegments(withEff), [{ start: 0, end: 8, effects: [{ type: 'mute' }] }], '挂了 mute→导出段随行带上 effects 链');

  // —— splitClipAt 复制效果到两半（叠加编辑下切开·两半各自继承同一效果链）——
  const cut = T.splitClipAt(withEff, 'c1', 4);
  assert.strictEqual(cut.tracks[0].clips.length, 2, '切成两段');
  assert.strictEqual(T.hasClipEffect(cut.tracks[0].clips[0], 'mute'), true, '前半继承 mute');
  assert.strictEqual(T.hasClipEffect(cut.tracks[0].clips[1], 'mute'), true, '后半继承 mute');
});

test('录屏创作·时间线·整片输出效果（项目级·主流剪辑式非破坏叠加）outputEffectList/hasOutputEffect/toggleOutputEffect + isClipEffectType：叠不同整片效果·去重定序·纯不可变·摘光去字段', async () => {
  // 整片输出效果＝加进度条/美化衬底（作用于整条成片·项目级，区别于挂在选中片段上的逐段效果）。存在 project.outputEffects，
  //   与逐段 effects 一样：全是返回新 project 的纯函数（不 mutate·可撤销），固定顺序恒为先美化衬底后加进度条（与后端/引擎同序·回执不撒谎）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const p0 = T.createProject(1280, 720, '#000000');

  // 没挂过＝空清单、false（向后兼容旧工程无 outputEffects 字段）
  assert.deepStrictEqual(T.outputEffectList(p0), [], '没挂过整片效果→空清单');
  assert.strictEqual(T.hasOutputEffect(p0, 'progress'), false, '没挂过→hasOutputEffect false');
  assert.strictEqual(p0.outputEffects, undefined, '新建项目不带 outputEffects 字段（旧工程 JSON 不变）');

  // 乱序挂：先 progress 后 beautify——清单必按固定顺序先衬底后进度条（去重定序·三处同序）
  const p1 = T.toggleOutputEffect(p0, 'progress');
  assert.deepStrictEqual(T.outputEffectList(p1), ['progress'], '挂上 progress→[progress]');
  assert.strictEqual(T.hasOutputEffect(p1, 'progress'), true, '挂上后 hasOutputEffect true');
  assert.strictEqual(T.outputEffectList(p0).length, 0, 'toggleOutputEffect 不 mutate 原项目（p0 仍空）');
  const p2 = T.toggleOutputEffect(p1, 'beautify');
  assert.deepStrictEqual(T.outputEffectList(p2), ['beautify', 'progress'], '再挂 beautify→固定顺序先衬底后进度条（不按挂上先后·按固定序）');

  // 再 toggle 同一个＝摘掉（项目级开关：亮→灭）
  const p3 = T.toggleOutputEffect(p2, 'progress');
  assert.deepStrictEqual(T.outputEffectList(p3), ['beautify'], 'toggle 已挂 progress→摘掉·剩 [beautify]');
  // 摘光→不带 outputEffects 字段（与旧工程 JSON 一字不差·零回归）
  const p4 = T.toggleOutputEffect(p3, 'beautify');
  assert.deepStrictEqual(T.outputEffectList(p4), [], '摘光→空清单');
  assert.strictEqual(p4.outputEffects, undefined, '摘光后不留空 outputEffects 字段（旧工程 JSON 不变·零回归）');

  // 未知类型→原样返回同引用（绝不臆造整片效果·绝不抛）
  assert.strictEqual(T.toggleOutputEffect(p0, 'no_such' as never), p0, 'toggleOutputEffect 未知类型→原样返回同引用');

  // —— isClipEffectType：逐段效果类型守卫（解码/清洗白名单共用·同一逻辑只留一处·由 EFFECT_LABELS 键派生）——
  //   beautify/progress 既在逐段效果 ClipEffectType 里、也被提升成整片效果 OutputEffectType（同一份引擎渲染·作用域不同），故这里也认它俩。
  assert.strictEqual(T.isClipEffectType('mute'), true, 'mute 是合法逐段效果类型');
  assert.strictEqual(T.isClipEffectType('sharpen'), true, 'sharpen 是合法逐段效果类型');
  assert.strictEqual(T.isClipEffectType('beautify'), true, 'beautify 也在 ClipEffectType 联合里（与整片效果同名复用同一份引擎渲染）→守卫认它');
  assert.strictEqual(T.isClipEffectType('no_such'), false, '未知→false');
  assert.strictEqual(T.isClipEffectType(3 as never), false, '非串→false（不崩）');
});

test('录屏创作·出厂默认效果（用户 2026-07-19「剪辑器默认选中锐化增清和默认加进度条」）：createStudioProject 默认勾进度条 + defaultVideoClipEffects 默认挂锐化·可摘·旧工程零回归', async () => {
  // 默认进度条＝新工程出厂勾上「加进度条」整片输出效果（用户可摘·摘光去字段）；默认锐化＝真实拍摄/导入的视频片段
  //   新建时默认挂一层「锐化增清」非破坏效果层（分割/复制继承·可随时摘）。旧工程不经过 createStudioProject（fromProjectContent 直建对象），
  //   存成什么样就是什么样（零回归）；createProject 保持裸建（旧门禁口径不动）。
  const T = await import('../../frontend/src/utils/timeline.js');

  // ① 新建剪辑工程默认勾「加进度条」；createProject 依旧裸（零回归）
  const sp = T.createStudioProject(1280, 720);
  assert.deepStrictEqual(T.outputEffectList(sp), ['progress'], '新工程默认勾上加进度条');
  const bare = T.createProject(1280, 720);
  assert.deepStrictEqual(T.outputEffectList(bare), [], 'createProject 仍裸建（旧工程/旧门禁零回归）');
  // 可摘：点掉进度条后字段一起去掉（与旧工程 JSON 口径一致）
  const off = T.toggleOutputEffect(sp, 'progress');
  assert.deepStrictEqual(T.outputEffectList(off), [], '默认勾的进度条可摘掉');
  assert.strictEqual(off.outputEffects, undefined, '摘光后不留 outputEffects 字段');
  assert.deepStrictEqual(T.outputEffectList(sp), ['progress'], 'toggle 不 mutate 原工程（纯不可变）');

  // ② 默认锐化：每次调用返回新数组、恰一层 sharpen、是合法效果类型
  const e1 = T.defaultVideoClipEffects();
  const e2 = T.defaultVideoClipEffects();
  assert.deepStrictEqual(e1, [{ type: 'sharpen' }], '默认视频片段效果＝一层锐化增清');
  assert.notStrictEqual(e1, e2, '两次调用不共享同一数组引用（防两段片段共改一份）');
  assert.strictEqual(T.isClipEffectType(e1[0].type), true, '默认效果是合法逐段效果类型');

  // ③ 编辑器接线（源码级·改一处先摸全链）：初始化与 buildProject 都走 createStudioProject；
  //    录像底轨 clip-0、摄像头 clip-cam、导入视频落轨/叠画中画 四处都挂 defaultVideoClipEffects（图片/音频/AI 生成不默认挂）。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/createStudioProject\(props\.videoWidth \|\| 1280, props\.videoHeight \|\| 720\)/.test(ed), '编辑器初始化必须走 createStudioProject（默认进度条）');
  assert.ok(/let p = createStudioProject\(w0, h0\)/.test(ed), 'buildProject 必须走 createStudioProject（默认进度条）');
  assert.ok(/id: 'clip-0',[\s\S]{0,220}effects: defaultVideoClipEffects\(\)/.test(ed), '录像底轨 clip-0 必须默认挂锐化增清');
  assert.ok(/id: 'clip-cam',[\s\S]{0,260}effects: defaultVideoClipEffects\(\)/.test(ed), '摄像头轨 clip-cam 必须默认挂锐化增清');
  assert.ok(/kind === 'video' \? \{ effects: defaultVideoClipEffects\(\) \}/.test(ed), '导入视频落轨必须默认挂锐化（音频不挂）');
  assert.ok(/m\.kind === 'video' \? \{ effects: defaultVideoClipEffects\(\) \}/.test(ed), '导入视频叠画中画必须默认挂锐化（图片不挂）');
});

test('录屏创作·时间线·去黑边项目级开关 hasAutoDeblack/toggleAutoDeblack：开→关纯不可变·关掉去字段（与旧工程 JSON 一字不差·零回归）', async () => {
  // 去黑边＝项目级布尔开关（作用于整条成片，导出时探测四周黑边、装画布之前裁掉），存在 project.autoDeblack。
  //   与整片输出效果同款：返回新 project 的纯函数（不 mutate·可撤销），关掉时连字段一起去掉（没开就不带·向后兼容旧工程）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const p0 = T.createProject(1280, 720, '#000000');

  // 没开过＝false，且新建项目不带 autoDeblack 字段（旧工程 JSON 不变）
  assert.strictEqual(T.hasAutoDeblack(p0), false, '没开过去黑边→hasAutoDeblack false');
  assert.strictEqual(p0.autoDeblack, undefined, '新建项目不带 autoDeblack 字段（旧工程 JSON 不变）');

  // 开：返回新项目、原项目不变（纯不可变·可撤销）
  const p1 = T.toggleAutoDeblack(p0);
  assert.strictEqual(T.hasAutoDeblack(p1), true, '开了去黑边→hasAutoDeblack true');
  assert.strictEqual(p1.autoDeblack, true, '开了带 autoDeblack:true 字段');
  assert.strictEqual(T.hasAutoDeblack(p0), false, 'toggleAutoDeblack 不 mutate 原项目（p0 仍关）');

  // 关：再 toggle 回去→摘掉字段（与旧工程 JSON 一字不差·零回归）
  const p2 = T.toggleAutoDeblack(p1);
  assert.strictEqual(T.hasAutoDeblack(p2), false, 'toggle 已开→关掉');
  assert.strictEqual(p2.autoDeblack, undefined, '关掉后不留 autoDeblack 字段（旧工程 JSON 不变·零回归）');
});

test('录屏创作·导出契约点断言 [1.13]：前端算的段/字幕，形状恰好是引擎 export_segments 两个消费口所读的形状（段＝下标取[0][1]的数组对·字幕＝键名取start/end/text的对象·两者不能互换）', async () => {
  // 「画布导出行为一致」里程碑门的跨层契约：前端 timeline.ts 算出「要导哪些段/哪些字幕」，
  //   跨网络交给引擎 screencut.export_segments 真拼片。这里钉死两侧「形状」严丝合缝——因为引擎两个消费口用的是两种不同的取值方式：
  //     · 段 segments：引擎按 **下标** 读 seg[0]/seg[1]（screencut.export_segments，源内时间秒·数组对）；
  //       而前端 timelineExportSegments 返回的是 {start,end} **对象**，StudioEditor 发送前必须 .map(s=>[s.start,s.end]) 转成数组对（见 StudioEditor.vue「导出成片」）。
  //     · 字幕 cues：引擎按 **键名** 读 c.get('start')/'end'/'text'（screencut.normalize_export_cues，成片压缩时间秒·对象）；
  //       前端 exportSubtitleCues 本就返回 {start,end,text} 对象，原样发送。
  //   两口取值方式相反——段漏了 .map 转数组、或字幕被误转成数组，任一侧形状漂移都会让引擎读空/抛错却没测能拦。本条把这条容易断的缝焊死。
  const T = await import('../../frontend/src/utils/timeline.js');

  // 一个既有视频段、又有字幕的真实工程：视频片裁过头（inPoint=2）→段应为源内 [2,8]；字幕一句落在片内。
  let r = T.addTrack(T.createProject(1280, 720), 'video');
  let p = T.addClip(r.project, r.trackId, { id: 'v', materialId: 'm', start: 0, duration: 6, inPoint: 2 });
  const sub = T.addSubtitleTrack(p, [{ start: 1, end: 3, text: '你好世界' }]);
  p = sub.project;

  // ① 段：前端对象 → StudioEditor 的上线转换（与 StudioEditor.vue 导出处逐字一致）→ 数组对
  const segObjs = T.timelineExportSegments(p);
  assert.deepStrictEqual(segObjs, [{ start: 2, end: 8 }], '前端段清单＝源内区间对象 {start:2,end:8}');
  const wireSegs = segObjs.map((s: { start: number; end: number }) => [s.start, s.end]);
  for (const seg of wireSegs) {
    assert.ok(Array.isArray(seg) && seg.length === 2, '上线后每段必是「二元数组」——引擎按下标 seg[0]/seg[1] 读，对象会读空');
    assert.ok(Number.isFinite(seg[0]) && Number.isFinite(seg[1]), '段两端必是有限数（引擎 float(seg[0]) 才不炸）');
    assert.ok(seg[1] > seg[0], '段终点必大于起点（源内正长区间）');
  }
  assert.deepStrictEqual(wireSegs, [[2, 8]], '上线数组对＝[[2,8]]，与引擎 segments=[[start,end],…] 契约同形');

  // ② 引擎消费口语义复刻（screencut.export_segments L517-529）：按下标读→夹到 [0,duration]→丢夹紧后 <=0.02s 的空段。
  //    喂上线数组对，断言「跨网络后语义存活」：够长时原样留、超素材尾被夹、夹到几乎零长被丢。
  const engineKeeps = (segs: number[][], duration: number): number[][] => {
    const keeps: number[][] = [];
    for (const seg of segs) {
      let s = Number(seg[0]);
      let e = Number(seg[1]); // 刻意用下标——与引擎一致；若上游误传对象，这里就取到 undefined→NaN，正好暴露
      if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
      s = Math.max(0, Math.min(s, duration));
      e = Math.max(0, Math.min(e, duration));
      if (e - s > 0.02) keeps.push([Math.round(s * 1000) / 1000, Math.round(e * 1000) / 1000]);
    }
    return keeps;
  };
  assert.deepStrictEqual(engineKeeps(wireSegs, 100), [[2, 8]], '素材够长→段原样留 [2,8]');
  assert.deepStrictEqual(engineKeeps(wireSegs, 5), [[2, 5]], '素材只到 5s→终点被夹回 5（导出稳定·不越素材尾）');
  assert.deepStrictEqual(engineKeeps(wireSegs, 2.01), [], '素材只到 2.01s→夹紧后仅 0.01s 空段被丢（切不出东西·不产假片）');

  // ③ 字幕：前端 exportSubtitleCues 返回的必是「键名可取的对象」——引擎 normalize_export_cues 按 c.get('start') 读，数组会读空。
  const cues = T.exportSubtitleCues(p);
  assert.ok(cues.length >= 1, '片内那句字幕必被导出（落在视频段内·成片压缩时间重映射后仍在）');
  for (const c of cues) {
    assert.ok(c && typeof c === 'object' && !Array.isArray(c), '每句字幕必是「对象」而非数组——引擎按键名 start/end/text 读，数组会全读空');
    assert.ok(Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start, '字幕起止必是有限数且正长');
    assert.ok(typeof c.text === 'string' && c.text.trim().length > 0, '字幕文字必非空（引擎丢空文字 cue）');
  }

  // ④ 两口形状不可互换（这正是最容易断的缝）：段是数组、字幕是对象——一旦谁抄成对方的形状，引擎那口立刻读空。
  assert.ok(Array.isArray(wireSegs[0]) && !Array.isArray(cues[0]), '段＝数组、字幕＝对象：两种取值方式各配各的形状，绝不能写反');

  // ⑤ 效果层向后兼容：挂了效果的段上线成「三元数组 [s,e,effects]」，第三位不能撞坏引擎按下标读 seg[0]/seg[1] 的老契约。
  //    主流剪辑式非破坏叠加把每段挂的效果放在 seg[2]，引擎 export_segments 读 s/e 仍走 [0][1]（额外读可选 [2] 当效果），二元段一字不变。
  const pe = T.setClipEffect(p, 'v', 'mute'); // 给那段视频挂「去掉声音」
  const segEff = T.timelineExportSegments(pe);
  assert.deepStrictEqual(segEff, [{ start: 2, end: 8, effects: [{ type: 'mute' }] }], '挂效果后前端段带 effects 链');
  const wireEff = segEff.map((s: { start: number; end: number; effects?: unknown[] }) =>
    (s.effects && s.effects.length ? [s.start, s.end, s.effects] : [s.start, s.end]));
  assert.deepStrictEqual(wireEff, [[2, 8, [{ type: 'mute' }]]], '上线＝三元数组 [s,e,effects]（挂了效果才有第三位）');
  // 引擎按下标读 s/e 完全不受第三位影响（复刻 export_segments L517-529 的取值语义）
  assert.deepStrictEqual(engineKeeps(wireEff as number[][], 100), [[2, 8]], '带 effects 的三元段·引擎 seg[0]/seg[1] 读出的 s/e 与二元段一致（第三位不干扰切拼）');
  assert.ok(Array.isArray((wireEff[0] as unknown[])[2]), 'seg[2]＝该段效果清单（供引擎 seg_effect_filters 翻成 ffmpeg 片段·s/e 之外的附加位）');
});

test('录屏创作·效果层白名单清洗 sanitizeStudioEffects [1.14]：后端边界只把**引擎已真能烧**的效果透进引擎·未知效果丢弃·同类只留一个·params 只留标量·脏值不炸', async () => {
  // 主流剪辑式非破坏叠加的后端安全闸：前端把每段挂的效果放进 timeline-export 的 segments[i][2]，
  //   路由在收录像字节前先用 sanitizeStudioEffects 洗一遍——引擎 screencut.seg_effect_filters 认得的（白名单）才透过去，
  //   否则等于把「引擎烧不了的效果」偷偷丢弃却让用户以为生效（违诚实）。本条钉死这道闸的每条规矩。
  const { sanitizeStudioEffects, STUDIO_EFFECT_TYPES } = await import('../src/studio/routes.js');

  // 白名单当前含引擎已落地 burn 的：「声音处理」整组三效果（去掉声音/清理杂音/统一音量）＋「画面处理」锐化增清 + 首尾淡入淡出 ＋「变时长组」变速/定格结尾/来回循环；每上线一个新效果的真实 burn 才会进白名单。
  //   声音三者在 screencut.seg_effect_filters 里往该段音频链尾追加滤镜（mute→volume=0、denoise→模块级 _DENOISE_AF、loudnorm→模块级 _LOUDNORM_AF）；
  //   sharpen 往该段视频链尾追加模块级同一条 _SHARPEN_VF（逐帧 unsharp·不改尺寸/时长）；fade 按该段时长把画面+声音一起淡。同一份常量绝不各造一套。
  //   变时长组改的是该段**输出时长**：speed（setpts + 同步 atempo 保音调）/ freeze（片尾 tpad 克隆末帧多停 hold 秒）/ boomerang（正放接倒放并静音·时长翻倍），
  //   引擎 _seg_speed_rate/_seg_freeze_hold/_seg_has_boomerang 逐段读参数烧、合成顺序恒为「变速→来回循环→定格」，前端 clipOutputDuration 用同一套算法把字幕重映射对齐（两端分毫不差）。
  assert.ok(STUDIO_EFFECT_TYPES.has('mute'), '「去掉声音」已在白名单（引擎 seg_effect_filters 已能烧）');
  assert.ok(STUDIO_EFFECT_TYPES.has('denoise'), '「清理杂音」已在白名单（引擎追加模块级同一条降噪链烧进该段音频）');
  assert.ok(STUDIO_EFFECT_TYPES.has('loudnorm'), '「统一音量」已在白名单（引擎追加模块级同一条响度归一烧进该段音频）');
  assert.ok(STUDIO_EFFECT_TYPES.has('sharpen'), '「锐化增清」已在白名单（引擎往该段视频链尾追加逐帧 unsharp·画面类第一个上线的可叠加 burn）');
  assert.ok(STUDIO_EFFECT_TYPES.has('fade'), '「首尾淡入淡出」已在白名单（引擎按该段时长把 fade/afade 烧进画面+声音链·画面 + 声音一起淡）');
  assert.ok(STUDIO_EFFECT_TYPES.has('speed'), '「变速」已在白名单（引擎 _seg_speed_rate 按 params.rate 逐段 setpts+atempo 变速·改该段输出时长·字幕由前端 clipOutputDuration 同算法重映射对齐）');
  assert.ok(STUDIO_EFFECT_TYPES.has('freeze'), '「定格结尾」已在白名单（引擎 _seg_freeze_hold 按 params.hold 在片尾 tpad 克隆末帧多停·该段输出时长＋hold）');
  assert.ok(STUDIO_EFFECT_TYPES.has('boomerang'), '「来回循环」已在白名单（引擎 _seg_has_boomerang 正放接倒放并静音·该段输出时长翻倍）');
  assert.ok(STUDIO_EFFECT_TYPES.has('beautify'), '「美化衬底·逐段」已在白名单（用户 2026-07-22「选中段点美化衬底只作用该段」·引擎 _seg_has_beautify 归一画布后裱衬底）');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'beautify' }]), [{ type: 'beautify' }], 'beautify 已接引擎逐段 burn→在白名单·原样透过');
  // 前端接线钉死：选中段→挂片段效果；没选中→提示先选段（★用户 2026-07-22 明令：绝不再裱整条成片·不动其他视频和海报/背景）
  const editorSrc2 = readStudioEditorSrc();
  assert.ok(/toggleBeautifySmart/.test(editorSrc2), '美化衬底按钮必须走 toggleBeautifySmart（选中段只裱该段）');
  assert.ok(/selVideoClip\.value[\s\S]{0,120}toggleSelEffect\('beautify'\)/.test(editorSrc2), '选中视频段时必须挂片段级 beautify 效果');
  assert.ok(/先在时间线上选中要裱的那一段视频/.test(editorSrc2), '没选中时必须提示先选段（绝不再裱整条成片）');
  assert.ok(!/else toggleOutEffect\('beautify'\)/.test(editorSrc2), '★没选中时绝不允许再裱整条成片（用户明令只裱选中的那一段·不动海报/背景）');
  assert.ok(/hasOutEffect\('beautify'\)[\s\S]{0,200}toggleOutEffect\('beautify'\)/.test(editorSrc2), '老整条成片衬底还开着时必须能一键关掉（它会把海报/背景一起框进去）');
  // 引擎接线钉死：多素材拼接链逐段烧衬底
  const cutSrc2 = readScreencutSrc(); // 合并读（_seg_has_beautify/_beautify_fit_f 已迁 screencutfilters）
  assert.ok(/_seg_has_beautify/.test(cutSrc2), '引擎必须有 _seg_has_beautify 逐段判定');
  assert.ok(/_beautify_fit_f/.test(cutSrc2) && /color=\{_BEAUTIFY_BG\}/.test(cutSrc2), '引擎必须在归一画布后裱衬底（与整片同一衬底色）');

  // —— 白名单效果原样保留（含变时长组·params 里的 rate/hold 原样透标量·由引擎夹取上下限）——
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'mute' }]), [{ type: 'mute' }], 'mute 在白名单→原样保留');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'denoise' }]), [{ type: 'denoise' }], 'denoise 在白名单→原样保留');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'loudnorm' }]), [{ type: 'loudnorm' }], 'loudnorm 在白名单→原样保留');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'sharpen' }]), [{ type: 'sharpen' }], 'sharpen 已接引擎 burn→在白名单·原样透过');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'fade' }]), [{ type: 'fade' }], 'fade 已接引擎 burn→在白名单·原样透过');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'speed', params: { rate: 2 } }]), [{ type: 'speed', params: { rate: 2 } }], 'speed 已接引擎 burn→在白名单·rate 标量原样透过（引擎夹取上下限）');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'freeze', params: { hold: 2 } }]), [{ type: 'freeze', params: { hold: 2 } }], 'freeze 已接引擎 burn→在白名单·hold 标量原样透过（引擎夹取上下限）');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'boomerang' }]), [{ type: 'boomerang' }], 'boomerang 已接引擎 burn→在白名单·无参数·原样透过');
  // —— 变时长组可与声音/画面效果同段叠加（各留一层·变速→来回循环→定格由引擎按固定顺序合成，与数组顺序无关）——
  assert.deepStrictEqual(
    sanitizeStudioEffects([{ type: 'speed', params: { rate: 2 } }, { type: 'boomerang' }, { type: 'freeze', params: { hold: 2 } }, { type: 'mute' }]),
    [{ type: 'speed', params: { rate: 2 } }, { type: 'boomerang' }, { type: 'freeze', params: { hold: 2 } }, { type: 'mute' }],
    '变速 + 来回循环 + 定格 + 去声可同段叠加·各留一层原样透过（引擎按固定顺序合成·字幕对轴由 clipOutputDuration 兜住）',
  );

  // —— 未知/非逐段效果丢弃（绝不假装转发）——
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'no_such_fx' }]), [], '未知效果→丢弃');
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'vertical' }]), [], '转竖屏＝整片画布选项（走 canvas 参数）·不是逐段效果→从逐段效果清单里丢弃（各按各的路透进引擎·绝不在这条里假装是段效果）');
  // —— 画面效果可与声音效果同段叠加（各留一层·锐化 + 统一音量）——
  assert.deepStrictEqual(
    sanitizeStudioEffects([{ type: 'sharpen' }, { type: 'loudnorm' }]),
    [{ type: 'sharpen' }, { type: 'loudnorm' }],
    '画面效果（锐化）与声音效果（统一音量）可同段叠加·按挂载顺序各留一层',
  );

  // —— 声音三效果可叠加（不同效果各一层：先清杂音再统一音量）——
  assert.deepStrictEqual(
    sanitizeStudioEffects([{ type: 'denoise' }, { type: 'loudnorm' }]),
    [{ type: 'denoise' }, { type: 'loudnorm' }],
    '声音处理组不同效果按挂载顺序各留一层',
  );

  // —— 同类只留一个（单实例语义：叠加＝不同效果各一层，不是同种叠两次）——
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'mute' }, { type: 'mute' }]), [{ type: 'mute' }], '同类效果只留一个');

  // —— params 只留原始标量（数字/字符串/布尔）·数组/对象/函数等复杂值剔掉 ——
  assert.deepStrictEqual(
    sanitizeStudioEffects([{ type: 'mute', params: { rate: 2, name: 'x', on: true, bad: { nested: 1 }, arr: [1] } }]),
    [{ type: 'mute', params: { rate: 2, name: 'x', on: true } }],
    'params 只留标量·嵌套对象/数组被剔',
  );
  assert.deepStrictEqual(sanitizeStudioEffects([{ type: 'mute', params: {} }]), [{ type: 'mute' }], '空 params→不带 params 字段');

  // —— 脏输入一律返回 []（绝不抛错、绝不把脏数据透进引擎）——
  assert.deepStrictEqual(sanitizeStudioEffects(null), [], 'null→[]');
  assert.deepStrictEqual(sanitizeStudioEffects('mute'), [], '字符串→[]');
  assert.deepStrictEqual(sanitizeStudioEffects([null, 3, 'x', { type: 'mute' }]), [{ type: 'mute' }], '混入脏项→只留合法白名单效果');
  assert.deepStrictEqual(sanitizeStudioEffects([{ nope: 1 }]), [], '缺 type→丢弃');
});

test('录屏创作·整片输出效果白名单清洗 sanitizeStudioOutputEffects [1.15]：只把**引擎已真能套**的整片效果透进引擎·未知丢弃·去重·按固定顺序先衬底后进度条·脏值不炸', async () => {
  // 整片输出效果＝美化衬底 / 加进度条（项目级·作用于拼好的整条成片，区别于逐段效果）。后端边界只把引擎 screencut._apply_output_effects 认得的透过去，
  //   固定顺序恒为「先 beautify 后 progress」（与引擎 _OUTPUT_EFFECT_ORDER / 前端 OUTPUT_EFFECT_ORDER 一致·三处同序·回执不撒谎）。
  const { sanitizeStudioOutputEffects, STUDIO_OUTPUT_EFFECT_ORDER } = await import('../src/studio/routes.js');

  // 白名单＝引擎已真能套的两个整片效果（每接一个新的整片渲染就往这里加一个）
  assert.deepStrictEqual([...STUDIO_OUTPUT_EFFECT_ORDER], ['beautify', 'progress'], '整片效果固定顺序＝先美化衬底后加进度条（与引擎/前端一致）');

  // 认字符串数组，也认 {type:…} 对象（与逐段效果同形·前端好复用）
  assert.deepStrictEqual(sanitizeStudioOutputEffects(['beautify']), ['beautify'], 'beautify 在白名单→保留');
  assert.deepStrictEqual(sanitizeStudioOutputEffects(['progress']), ['progress'], 'progress 在白名单→保留');
  assert.deepStrictEqual(sanitizeStudioOutputEffects([{ type: 'beautify' }, { type: 'progress' }]), ['beautify', 'progress'], '{type} 对象形也认');

  // 乱序给 → 恒按固定顺序先衬底后进度条（三处同序·回执不撒谎）
  assert.deepStrictEqual(sanitizeStudioOutputEffects(['progress', 'beautify']), ['beautify', 'progress'], '乱序输入→固定顺序先衬底后进度条');
  // 去重
  assert.deepStrictEqual(sanitizeStudioOutputEffects(['beautify', 'beautify', 'progress']), ['beautify', 'progress'], '同一整片效果只留一个');
  // 未知/逐段效果名 → 丢弃（绝不把逐段效果误当整片效果）
  assert.deepStrictEqual(sanitizeStudioOutputEffects(['fade', 'sharpen', 'no_such']), [], '逐段效果名/未知→丢弃（绝不误当整片效果）');
  // 脏值不炸
  assert.deepStrictEqual(sanitizeStudioOutputEffects(null), [], 'null→[]');
  assert.deepStrictEqual(sanitizeStudioOutputEffects('beautify'), [], '字符串→[]');
  assert.deepStrictEqual(sanitizeStudioOutputEffects([null, 3, { nope: 1 }, { type: 'beautify' }]), ['beautify'], '混入脏项→只留合法白名单整片效果');
});

test('录屏创作·导出请求共用解析器·时间线片段 parseTimelineSegments / parseTimelineSegmentsMulti [1.16]：单素材[s,e]与多素材[source,s,e]两套形状各自解析·效果层白名单清洗·时长零丢弃·多素材 source 越界整段丢·脏值不炸', async () => {
  // 单素材 /timeline-export 与多素材 /timeline-export-multi 共用同一套片段解析（同一逻辑只留一处）：
  //   单素材段＝[start,end(,effects)]（源内秒）；多素材段＝[source,start,end(,effects)]（source＝取自第几个素材·0基整数·start/end 是该素材内的秒）。
  const { parseTimelineSegments, parseTimelineSegmentsMulti } = await import('../src/studio/routes.js');

  // —— 单素材：两端强转数字、时长 <=0.02s 丢、effects 白名单清洗（无效果仍是 2 元组·与引擎逐字节零回归）
  assert.deepStrictEqual(parseTimelineSegments([[0, 5], [10, 15]]), [[0, 5], [10, 15]], '合法段原样保留');
  assert.deepStrictEqual(parseTimelineSegments([[0, 5, [{ type: 'mute' }]]]), [[0, 5, [{ type: 'mute' }]]], '带白名单效果的段→3 元组带 effects');
  assert.deepStrictEqual(parseTimelineSegments([[0, 5, [{ type: 'no_such' }]]]), [[0, 5]], '效果被清洗空→退回 2 元组（无效果的段不带 effects·零回归形状）');
  assert.deepStrictEqual(parseTimelineSegments([[5, 5]]), [], '时长为零的段丢弃');
  assert.deepStrictEqual(parseTimelineSegments([[0, 0.01]]), [], '时长 <=0.02s 的段丢弃（切不出东西）');
  assert.deepStrictEqual(parseTimelineSegments([['a', 'b']]), [], '两端非数字→丢弃');
  assert.deepStrictEqual(parseTimelineSegments('x'), [], '非数组→[]');
  assert.deepStrictEqual(parseTimelineSegments(null), [], 'null→[]');

  // —— 多素材：source 必须是 [0,srcCount) 的整数，否则整段丢（绝不指向不存在的素材）
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[0, 0, 5], [1, 1, 3]], 2), [[0, 0, 5], [1, 1, 3]], '合法多素材段原样保留（source 在范围内）');
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[0, 0, 5, [{ type: 'mute' }]]], 2), [[0, 0, 5, [{ type: 'mute' }]]], '多素材段的效果层在第 4 位·白名单清洗后带上');
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[0, 0, 5, [{ type: 'no_such' }]]], 2), [[0, 0, 5]], '效果清洗空→退回 3 元组');
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[2, 0, 5]], 2), [], 'source 越上界（>=srcCount）→整段丢');
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[-1, 0, 5]], 2), [], 'source 越下界（<0）→整段丢');
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[0.5, 0, 5]], 2), [], 'source 非整数→整段丢');
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[0, 5, 5]], 2), [], '时长为零→丢');
  assert.deepStrictEqual(parseTimelineSegmentsMulti([[0, 0, 5]], 0), [], 'srcCount<=0（没素材）→[]');
  assert.deepStrictEqual(parseTimelineSegmentsMulti('x', 2), [], '非数组→[]');

  // —— 底轨画面框（W6·所有视频都能像画中画一样拖动缩放）：底轨这段被拖成画中画小窗时带第 5 位归一框 [source,start,end,effects,box]（此时 effects 恒在位·可空数组占位对齐）
  assert.deepStrictEqual(
    parseTimelineSegmentsMulti([[0, 0, 5, [], { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }]], 2),
    [[0, 0, 5, [], { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }]],
    '底轨拖框段→第 5 位带归一框（effects 空数组占位对齐·合法框原样保留）');
  assert.deepStrictEqual(
    parseTimelineSegmentsMulti([[0, 0, 5, [{ type: 'mute' }], { x: 0.2, y: 0.2, w: 0.4, h: 0.4 }]], 2),
    [[0, 0, 5, [{ type: 'mute' }], { x: 0.2, y: 0.2, w: 0.4, h: 0.4 }]],
    '底轨拖框段同时挂了效果→效果与框都带上');
  assert.deepStrictEqual(
    parseTimelineSegmentsMulti([[0, 0, 5, [], { x: 'bad', y: 0.1, w: 0.5, h: 0.5 }]], 2),
    [[0, 0, 5]],
    '框脏（有非有限数）→只丢框、退回 3 元组铺满画布（绝不因脏框丢整段视频）');
  assert.deepStrictEqual(
    parseTimelineSegmentsMulti([[0, 0, 5, [{ type: 'mute' }], 'notabox']], 2),
    [[0, 0, 5, [{ type: 'mute' }]]],
    '框非对象→只丢框、效果仍在（退回 4 元组）');
});

test('录屏创作·底轨画面框清洗 sanitizeExportBox [1.16b·W6+放大看局部]：小窗归一框 + 放大到超出画布(w/h≤8)·放大即平移(x/y可负)·非对象/任一轴非有限→null（只丢框不丢段）', async () => {
  // 底轨（主视频）也能像画中画一样拖动缩放：拖成小窗后这段导出段带第 5 位归一框 {x,y,w,h}；后端边界先结构清洗一遍（引擎再防御纵深收口）。
  //   红线：脏框只丢框、退回「铺满画布」老渲染，绝不因一只脏框丢掉整段视频（那会让用户的画面凭空消失）。
  //   ★放大看局部（用户 2026-07-18）：w/h 可 >1（至多 8·画布 8 倍），x/y 放大后可为负（放大即平移看局部）——下游上限绝不能小于前端上游，否则导出这环把「放大」悄悄砍回铺满（5e 串接铁律）。
  const { sanitizeExportBox } = await import('../src/studio/routes.js');
  assert.deepStrictEqual(sanitizeExportBox({ x: 0.1, y: 0.2, w: 0.5, h: 0.5 }), { x: 0.1, y: 0.2, w: 0.5, h: 0.5 }, '合法框原样保留');
  assert.strictEqual(sanitizeExportBox(null), null, 'null→null');
  assert.strictEqual(sanitizeExportBox('box'), null, '字符串→null');
  assert.strictEqual(sanitizeExportBox([0.1, 0.1, 0.5, 0.5]), null, '数组→null（只认 {x,y,w,h} 对象）');
  assert.strictEqual(sanitizeExportBox({ x: NaN, y: 0.1, w: 0.5, h: 0.5 }), null, '任一轴非有限数→null（退回铺满·不炸）');
  assert.strictEqual(sanitizeExportBox({ x: 0.1, y: 0.1, w: 0.5 }), null, '缺一轴（h 为 undefined→NaN）→null');
  assert.deepStrictEqual(sanitizeExportBox({ x: 0.5, y: 0.5, w: 0.005, h: 0 }), { x: 0.5, y: 0.5, w: 0.02, h: 0.02 }, 'w/h 至少留 0.02 面积（塌到 0 也兜到最小可见框·引擎再判是否退回铺满）');
  // —— 没放大（size<1）：x/y 夹到 [0,1−size]（框不越画布右/下缘）·与老口径同一最终结果·零回归 ——
  assert.deepStrictEqual(sanitizeExportBox({ x: 0.9, y: 0.9, w: 0.5, h: 0.5 }), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, '未放大·x/y 夹到 [0,1−size]（0.9→0.5·框贴右下不越界·与引擎 _box_pos_norm 同口径）');
  // —— ★放大到超出画布看局部：w/h 保到 ≤8（绝不砍回 1）·放大即平移 x/y 可负（居中放大 1.5× ＝ x=y=−0.25）——
  assert.deepStrictEqual(sanitizeExportBox({ x: -0.25, y: -0.25, w: 1.5, h: 1.5 }), { x: -0.25, y: -0.25, w: 1.5, h: 1.5 }, '放大 1.5× 居中：w/h 保 1.5(不砍回 1)·x/y 保 −0.25(放大即平移·可负)——这正是「放大看局部」在导出环不被砍回铺满的命门');
  assert.deepStrictEqual(sanitizeExportBox({ x: 1.5, y: -0.3, w: 2, h: 0.5 }), { x: 0, y: 0, w: 2, h: 0.5 }, '放大轴(w=2)：x 夹 [1−2,0]=[−1,0]→1.5 收到 0；未放大轴(h=0.5)：y 夹 [0,0.5]→−0.3 收到 0；w=2 保住(不砍回 1)');
  assert.deepStrictEqual(sanitizeExportBox({ x: -5, y: 0, w: 3, h: 3 }), { x: -2, y: 0, w: 3, h: 3 }, '放大 3×：x/y 夹 [1−3,0]=[−2,0]→x=−5 收到 −2(平移到边·画布恒被填满)·y=0 在区间内保 0');
  assert.deepStrictEqual(sanitizeExportBox({ x: -10, y: 0.3, w: 20, h: 20 }), { x: -7, y: 0, w: 8, h: 8 }, '超大请求(w/h=20)：先夹到画布 8 倍上限(与前端 MAX_BOX_SCALE/引擎 _BOX_MAX_SCALE 同值)·再按 8× 夹 x/y∈[1−8,0]=[−7,0]→x=−10 收到 −7·y=0.3 收到 0');
});

test('录屏创作·导出请求共用解析器·画中画叠加层 parseOverlays [1.18]：source 越界/非整整层丢·任何非有限数整层丢·零时长/零面积丢·合法层九字段原样保留·脏值不炸', async () => {
  // 画中画合成 /timeline-export-composite 用它把前端来的叠加层清洗干净（绝不把脏框透给引擎·糊出错位画面）：
  //   每层 = {source（取自第几个素材·0基整数）, s,e（该素材内的秒）, t（落在成片里的时间）, x,y,w,h（归一 0..1 的位置和大小·左上原点·w/h 是画布占比）}。
  //   与时间线段解析同源思路：source 越界/非整整层丢、任何字段非有限数整层丢、零时长/零面积丢；合法层九字段（连 source）原样带上。
  const { parseOverlays } = await import('../src/studio/routes.js');
  const one = { source: 0, s: 0, e: 3, t: 1, x: 0.6, y: 0.05, w: 0.35, h: 0.35 };
  assert.deepStrictEqual(parseOverlays([one], 2), [one], '合法叠加层·九字段原样保留');
  assert.deepStrictEqual(parseOverlays([{ ...one, source: 2 }], 2), [], 'source 越上界（>=srcCount）→整层丢');
  assert.deepStrictEqual(parseOverlays([{ ...one, source: -1 }], 2), [], 'source 越下界（<0）→整层丢');
  assert.deepStrictEqual(parseOverlays([{ ...one, source: 0.5 }], 2), [], 'source 非整数→整层丢（绝不指向不存在的素材）');
  assert.deepStrictEqual(parseOverlays([{ ...one, x: NaN }], 2), [], '任何字段非有限数→整层丢（绝不透脏框）');
  assert.deepStrictEqual(parseOverlays([{ ...one, e: 0 }], 2), [], '零/负时长（e-s<=0.02s）→丢');
  assert.deepStrictEqual(parseOverlays([{ ...one, w: 0 }], 2), [], '零宽（零面积）→丢');
  assert.deepStrictEqual(parseOverlays([{ ...one, h: 0 }], 2), [], '零高（零面积）→丢');
  assert.deepStrictEqual(parseOverlays([one], 0), [], 'srcCount<=0（没素材）→[]');
  assert.deepStrictEqual(parseOverlays('x', 2), [], '非数组→[]');
  assert.deepStrictEqual(parseOverlays(null, 2), [], 'null→[]');
  assert.deepStrictEqual(parseOverlays([null, 3, 'y', one], 2), [one], '混入脏项→只留合法层');
});

test('录屏创作·画中画旋转/不透明度经 parseOverlays 透传（用户「叠加/画中画」主流剪辑式变换）：真设过才带键·夹到合法范围·缺省/脏值当默认不丢层·零回归', async () => {
  // 画中画整体旋转（度·缺省 0）/不透明度（0..1·缺省 1）是**可选变换**：不填/非有限数一律当缺省（绝不因缺它们丢层）；
  //   只在真设过（非缺省）时才写进条目——没设的叠加层逐字节维持 {source,s,e,t,x,y,w,h}（与引擎 export_composite 同口径·老工程/老导出计划一字不动）。
  const { parseOverlays } = await import('../src/studio/routes.js');
  const one = { source: 0, s: 0, e: 3, t: 1, x: 0.6, y: 0.05, w: 0.35, h: 0.35 };
  // ① 缺省不带键（零回归红线）：不填 rotate/opacity → 八字段·绝不凭空多出这两个键
  assert.deepStrictEqual(parseOverlays([one], 2), [one], '不填旋转/透明度→八字段原样·绝不多出 rotate/opacity 键（零回归）');
  // ② 显式填默认值（rotate=0 / opacity=1）等价于不填·同样不带键
  assert.deepStrictEqual(parseOverlays([{ ...one, rotate: 0, opacity: 1 }], 2), [one], '显式填默认值(0/1)＝不填·不带键');
  // ③ 非有限数当缺省·绝不丢层（旋转/透明度是可选项·脏值只回退默认·不牵连整层）
  assert.deepStrictEqual(parseOverlays([{ ...one, rotate: NaN, opacity: 'x' as unknown as number }], 2), [one], '旋转/透明度非有限数→当缺省·层照留（不丢层·不带键）');
  // ④ 真设过（非缺省）→ 如实带上
  assert.deepStrictEqual(parseOverlays([{ ...one, rotate: -30 }], 2), [{ ...one, rotate: -30 }], '设了旋转→带 rotate 键');
  assert.deepStrictEqual(parseOverlays([{ ...one, opacity: 0.5 }], 2), [{ ...one, opacity: 0.5 }], '设了透明度→带 opacity 键');
  assert.deepStrictEqual(parseOverlays([{ ...one, rotate: 45, opacity: 0.75 }], 2), [{ ...one, rotate: 45, opacity: 0.75 }], '两者都设→两键都带');
  // ⑤ 越界夹到合法范围：rotate∈[-360,360]、opacity∈[0,1]
  assert.deepStrictEqual(parseOverlays([{ ...one, rotate: 500 }], 2), [{ ...one, rotate: 360 }], 'rotate 越上界→夹到 360');
  assert.deepStrictEqual(parseOverlays([{ ...one, rotate: -500 }], 2), [{ ...one, rotate: -360 }], 'rotate 越下界→夹到 -360');
  assert.deepStrictEqual(parseOverlays([{ ...one, opacity: 1.7 }], 2), [one], 'opacity 越上界→夹到 1.0（=默认→不带键）');
  assert.deepStrictEqual(parseOverlays([{ ...one, opacity: -0.3 }], 2), [{ ...one, opacity: 0 }], 'opacity 越下界→夹到 0（全透明·如实带键）');
});

test('录屏创作·画中画源图裁剪经 parseOverlays 透传 + sanitizeExportCrop 清洗（用户 2026-07-18「图片在线实时剪切」）：真裁过才带 crop 键·满幅/脏框当不裁不丢层·裁剪框收口进源图边界·零回归', async () => {
  // 源图裁剪框（{x,y,w,h}·相对素材本身 0..1·左上原点）是**可选项**：不填/满幅/脏值一律当「不裁」（绝不因它丢层）；只在真裁过（非满幅·结构合法）时才写进条目——
  //   没裁的叠加层逐字节维持 {source,s,e,t,x,y,w,h}（与引擎 _overlay_parts / 前端 resolveCrop 同口径·老工程一字不动）。裁剪框越界收口进源图边界（绝不透 out-of-bounds 让 ffmpeg 炸）。
  const { parseOverlays, sanitizeExportCrop } = await import('../src/studio/routes.js');
  const one = { source: 0, s: 0, e: 3, t: 1, x: 0.6, y: 0.05, w: 0.35, h: 0.35 };
  // ① 缺省/满幅不带键（零回归红线）
  assert.deepStrictEqual(parseOverlays([one], 2), [one], '不填 crop→八字段原样·绝不多出 crop 键（零回归）');
  assert.deepStrictEqual(parseOverlays([{ ...one, crop: { x: 0, y: 0, w: 1, h: 1 } }], 2), [one], '满幅 crop {0,0,1,1}（整幅都要）＝不裁·不带键');
  // ② 脏 crop 当不裁·绝不丢层（crop 是可选项·脏值只回退整幅·不牵连整层）
  assert.deepStrictEqual(parseOverlays([{ ...one, crop: { x: NaN, y: 0, w: 0.5, h: 0.5 } }], 2), [one], 'crop 有非有限轴→当不裁·层照留（不丢层·不带键）');
  assert.deepStrictEqual(parseOverlays([{ ...one, crop: 'x' }], 2), [one], 'crop 非对象→当不裁·层照留');
  // ③ 真裁过（非满幅）→ 如实带上 crop 键（相对素材本身 0..1）
  assert.deepStrictEqual(parseOverlays([{ ...one, crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.5 } }], 2),
    [{ ...one, crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.5 } }], '真裁过→带 crop 键');
  // ④ sanitizeExportCrop 单独校验收口：w/h 夹 [0.02,1]、x/y 夹 [0,1−w]/[0,1−h]、满幅/脏值→null
  assert.deepStrictEqual(sanitizeExportCrop({ x: 0.8, y: 0.8, w: 0.5, h: 0.5 }), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, 'x/y 太靠右下→夹回 1−size（右下贴边不越界）');
  assert.deepStrictEqual(sanitizeExportCrop({ x: -0.3, y: 0.2, w: 3, h: 0.001 }), { x: 0, y: 0.2, w: 1, h: 0.02 }, 'w 出格夹到 1·h 太小抬到 0.02·x 负夹到 0（w=1 故 x∈[0,0]）');
  assert.strictEqual(sanitizeExportCrop({ x: 0, y: 0, w: 1, h: 1 }), null, '满幅→null（不裁）');
  assert.strictEqual(sanitizeExportCrop('x'), null, '非对象→null');
  assert.strictEqual(sanitizeExportCrop({ x: 0.1, y: 0.1, w: Infinity, h: 0.5 }), null, '非有限轴→null（不裁·不炸）');
});

test('录屏创作·叠加层静音链（用户 2026-07-19「视频大模型生成的视频自动去掉声音，防止和原视频声音重叠」）：前端计划带 effects:[mute]→后端 parseOverlays 白名单放行→引擎不混它的原声', async () => {
  // 全链：①剪辑器里挂「去掉声音」的叠加片段，导出计划带上 effects:['mute']；②后端 parseOverlays 只放行 'mute'（其余丢弃·不臆造）；
  // ③引擎 build_composite_filter 跳过它的原声（门禁在引擎 test_screencut.test_muted_overlay_audio_skipped）。预览早已同款静音（所见即所得）。
  const T = await import('../../frontend/src/utils/timeline.js');
  // ① 前端导出计划：挂了 mute 的叠加层带 effects:['mute']；没挂的逐字节不带（零回归）
  let p = T.createProject(1280, 720);
  let r = T.addTrack(p, 'video');
  p = T.addClip(r.project, r.trackId, { id: 'base', materialId: 'm0', start: 0, duration: 8, inPoint: 0 });
  r = T.addTrack(p, 'video');
  p = T.addClip(r.project, r.trackId, { id: 'ov-mute', materialId: 'm1', start: 1, duration: 3, inPoint: 0, effects: [{ type: 'mute' }] });
  p = T.addClip(p, r.trackId, { id: 'ov-voice', materialId: 'm2', start: 1, duration: 3, inPoint: 0 });
  const plan = T.timelineExportPlanComposite(p);
  const ovMute = plan.overlays.find((o: { source: number }) => o.source === plan.materialIds.indexOf('m1')) as { effects?: string[] };
  const ovVoice = plan.overlays.find((o: { source: number }) => o.source === plan.materialIds.indexOf('m2')) as { effects?: string[] };
  assert.deepStrictEqual(ovMute.effects, ['mute'], '挂 mute 的叠加层必须带 effects:[mute]（导出时它的原声不混进成片）');
  assert.strictEqual(ovVoice.effects, undefined, '没挂 mute 的叠加层不带 effects 键（零回归）');
  // ② 后端 parseOverlays：白名单只放行 'mute'，其余效果字符串丢弃；没带的层不带键（零回归）
  const { parseOverlays } = await import('../src/studio/routes.js');
  const one = { source: 0, s: 0, e: 3, t: 1, x: 0.6, y: 0.05, w: 0.35, h: 0.35 };
  assert.deepStrictEqual(parseOverlays([{ ...one, effects: ['mute'] }], 2), [{ ...one, effects: ['mute'] }], '带 mute→如实透传');
  assert.deepStrictEqual(parseOverlays([{ ...one, effects: ['sharpen', 'mute'] }], 2), [{ ...one, effects: ['sharpen', 'mute'] }], '混杂效果放行白名单（mute/beautify/sharpen/fade·用户 2026-07-23 画中画效果也要所见即所得）');
  assert.deepStrictEqual(parseOverlays([{ ...one, effects: ['boomerang'] }], 2), [one], '白名单之外（boomerang 不是叠加层效果名）→不带 effects 键（不臆造·零回归）');
  assert.deepStrictEqual(parseOverlays([{ ...one, effects: 'mute' }], 2), [one], 'effects 非数组→不带键（脏值不炸）');
  // ③ 画中画外形（用户 2026-07-20「圆角、圆形按钮」）：白名单只放行 rounded/circle；其余当矩形（零回归）
  assert.deepStrictEqual(parseOverlays([{ ...one, shape: 'circle' }], 2), [{ ...one, shape: 'circle' }], '圆形→如实透传');
  assert.deepStrictEqual(parseOverlays([{ ...one, shape: 'rounded' }], 2), [{ ...one, shape: 'rounded' }], '圆角矩形→如实透传');
  assert.deepStrictEqual(parseOverlays([{ ...one, shape: 'triangle' }], 2), [one], '脏形状→当矩形不带键（零回归）');
  // ③b 画中画边框（用户 2026-07-20「流动玻璃质感」）：白名单只放行 glass；其余当无边框（零回归）
  assert.deepStrictEqual(parseOverlays([{ ...one, border: 'glass' }], 2), [{ ...one, border: 'glass' }], '玻璃边框→如实透传');
  assert.deepStrictEqual(parseOverlays([{ ...one, border: 'gold' }], 2), [one], '脏边框→当无边框不带键（零回归）');
  // ④ 前端导出计划随行带 shape（clipShape 真设过才带·缺省矩形不带）
  let p2 = T.addTrack(T.createProject(1280, 720), 'video');
  let q2 = T.addClip(p2.project, p2.trackId, { id: 'b', materialId: 'm0', start: 0, duration: 8, inPoint: 0 });
  const r2 = T.addTrack(q2, 'video');
  q2 = T.addClip(r2.project, r2.trackId, { id: 'ov-shape', materialId: 'm1', start: 1, duration: 3, inPoint: 0, shape: 'circle' } as never);
  const plan2 = T.timelineExportPlanComposite(q2);
  const ovShape = plan2.overlays.find((o: { source: number }) => o.source === plan2.materialIds.indexOf('m1')) as { shape?: string };
  assert.strictEqual(ovShape.shape, 'circle', '挂了圆形的叠加层导出计划必须带 shape（否则预览圆、导出方）');
});

test('录屏创作·图文成片全链（第四期 4.2+4.3 后台化）：引擎 studio-textvideo 子命令→后端 /jobs 后台任务（发起即回 id·轮询进度·关页不丢）→前端 api + 面板页签后台模式', async () => {
  const fsr = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.ok(fsr.includes("'studio-textvideo'"), 'engine-run 子命令联合类型必须含 studio-textvideo');
  const cli = readCliSrc();
  assert.ok(/studio-textvideo/.test(cli) && /cmd_studio_textvideo/.test(cli), '引擎 cli 必须注册 studio-textvideo');
  assert.ok(/plan_text_video_scenes/.test(cli) && /text_video_project/.test(cli), 'cli 必须用纯核分镜与装配函数（同一逻辑只留一处）');
  const rt = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8');
  assert.ok(/r\.post\('\/jobs'/.test(rt) && /r\.get\('\/jobs'/.test(rt), '后端必须有后台任务的发起与查询路由（/jobs）');
  assert.ok(/StudioJobsManager/.test(rt), 'studio 路由必须接后台任务管理器');
  assert.ok(!/r\.post\('\/text-video'/.test(rt), '同步版 /text-video 路由必须删净（同一逻辑只留后台化一处）');
  const jb = fs.readFileSync(new URL('../src/studio/jobs.ts', import.meta.url), 'utf8');
  assert.ok(/class StudioJobsStore/.test(jb) && /class StudioJobsManager/.test(jb), '必须有后台任务存储与管理器');
  assert.ok(/resolveRole\(job\.workspaceKey, 'image'\)/.test(jb) && /resolveRole\(job\.workspaceKey, 'voice'\)/.test(jb), '生图/语音配置必须与能力探测同源（resolveRole）');
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8');
  assert.ok(/studioStartTextVideoJob/.test(api) && /studioGetJob/.test(api) && /studioListJobs/.test(api), '前端 api 必须有后台任务的发起/轮询/列举');
  assert.ok(!/studioTextVideo\b/.test(api.replace(/studioStartTextVideoJob/g, '')), '同步版 studioTextVideo 必须删净（同一逻辑只留一处）');
  const panel = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8');
  assert.ok(/tab === 'textvideo'/.test(panel) && /genTextVideo/.test(panel) && /startTvPoll/.test(panel), '面板「图文成片」必须走后台任务模式（发起+轮询）');
  assert.ok(/studioListJobs/.test(panel), '面板必须在打开时恢复在跑的任务（关页/刷新回来接着看）');
});

test('录屏创作·画中画外形按钮 + 画面比例真生效 + 图片隐藏变速（用户 2026-07-20 三条）', async () => {
  // ① setClipShape 纯核：设圆/圆角、回矩形去字段、纯不可变、查无原样返回
  const T = await import('../../frontend/src/utils/timeline.js');
  let r = T.addTrack(T.createProject(1280, 720), 'video');
  let p = T.addClip(r.project, r.trackId, { id: 'a', materialId: 'm', start: 0, duration: 5, inPoint: 0 });
  const circ = T.setClipShape(p, 'a', 'circle');
  assert.strictEqual(T.clipShape(circ.tracks[0].clips[0]), 'circle', '设圆形→clipShape 读出 circle');
  assert.strictEqual(T.clipShape(p.tracks[0].clips[0]), undefined, '纯不可变（原项目不动）');
  const back = T.setClipShape(circ, 'a', undefined);
  assert.strictEqual(back.tracks[0].clips[0].shape, undefined, '回矩形→shape 字段一起去掉（保持旧工程 JSON 口径）');
  assert.strictEqual(T.setClipShape(p, 'nope', 'circle'), p, '查无该片段→原样返回同引用（绝不抛）');
  // ② 编辑器接线：外形按钮组（矩形/圆角/圆形）+ pickShape 写回 + 预览 borderRadius 即时体现
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/画中画外形/.test(ed) && /pickShape\('circle'\)/.test(ed) && /pickShape\('rounded'\)/.test(ed), '属性面板必须有「画中画外形」按钮组（矩形/圆角/圆形）');
  assert.ok(/function pickShape\(/.test(ed) && /setClipShape\(project\.value/.test(ed), 'pickShape 必须经 setClipShape 写回（可撤销）');
  assert.ok(/const side = Math\.min\(b\.w \* cw, b\.h \* ch\)/.test(ed) && /setClipBox\(p, id/.test(ed), '选「圆形」必须顺手把框定成方形（保中心）——否则 border-radius:50% 在非方框上是椭圆（用户 2026-07-20）');
  assert.ok(/centerSquareCrop/.test(ed) && /setClipCrop\(p, id, sq\)/.test(ed), '选「圆形」必须把素材两边居中裁成方形（内容不拉伸·用户 2026-07-20 的正解）');
  assert.ok(/恢复整幅（=不裁·与没裁一字不差）|FULL_FRAME_CROP/.test(ed), '换回矩形/圆角必须把自动方形裁撤掉（用户手动裁的不动）');
  // ②.6 点圆形替掉用户手动裁→换回矩形必须原样恢复（绝不偷偷丢用户的裁剪成果）：暂存 preCircleUserCrop + sameCropBox 认出「咱自动加的那个」
  assert.ok(typeof T.sameCropBox === 'function', 'timeline 必须导出 sameCropBox 纯函数（容差判等裁剪框）');
  assert.ok(T.sameCropBox({ x: 0.25, y: 0, w: 0.5, h: 1 }, { x: 0.2505, y: 0, w: 0.5, h: 1 }), 'sameCropBox：容差内判同一个');
  assert.ok(!T.sameCropBox({ x: 0.25, y: 0, w: 0.5, h: 1 }, { x: 0.1, y: 0.1, w: 0.4, h: 0.4 }), 'sameCropBox：不同的裁剪框绝不误判同一个（否则用户手动裁会被误撤）');
  assert.ok(/preCircleUserCrop\.set\(id/.test(ed) && /preCircleUserCrop\.get\(id\)/.test(ed) && /sameCropBox\(cur, sq\)/.test(ed), '点圆形前必须暂存用户手动裁（preCircleUserCrop）·换回时原样恢复');
  assert.ok(/const saved = preCircleUserCrop\.get\(id\);[\s\S]{0,120}saved \? \{ \.\.\.saved \} : \{ \.\.\.FULL_FRAME_CROP \}/.test(ed), '换回矩形/圆角：有暂存的用户手动裁就恢复它、没有才回满幅');
  assert.ok(/borderRadius = o\.shape === 'circle' \? '50%' : '14%'/.test(ed), '预览必须按外形上 borderRadius（圆 50%/圆角 14%·所见即所得）');
  // ②.5 画布真实分辨率（用户 2026-07-20「进剪辑器画布缩成 1280×720」）：immediate watch 跑在挂载前会漏首次装载→onMounted 必须补装素材地址
  assert.ok(/function applyPreviewSrc\(/.test(ed) && /applyPreviewSrc\(previewMaterialUrl\.value\)/.test(ed), 'onMounted 必须补装 applyPreviewSrc（否则 onPreviewMeta 永不触发·画布停在 1280×720 默认兜底）');
  // ③ 画面比例真生效（选中图片时把框重定形成所选比例·宽不动、高换算、中心不动）
  assert.ok(/function pickGenAspect\(/.test(ed) && /function applyAspectToSelBox\(/.test(ed), '必须有 pickGenAspect + applyAspectToSelBox（画面比例真生效）');
  assert.ok(/const h = Math\.min\(8, Math\.max\(0\.02, \(w \* cw\) \/ \(ch \* r\)\)\)/.test(ed), '框高必须按目标比例经画布归一换算');
  assert.ok(/const y = box\.y \+ \(box\.h - h\) \/ 2/.test(ed), '高度变化必须以中心为轴');
  assert.ok(/selectedIsImage\.value/.test(ed), '只在选中图片时定形（视频/字幕不动·零回归）');
  // ④ 图片隐藏变速（只有视频才有播放快慢）
  assert.ok(/v-if="selectedTrackKind !== 'text' && !selectedIsImage"[\s\S]{0,40}se-field-speed/.test(ed), '图片片段不得显示变速控件（用户：图片没必要有变速）');
  // ⑤ 玻璃边框（用户 2026-07-20「加一个流动玻璃质感边框」）：按钮组 + pickBorder 写回 + 预览玻璃类 + 导出计划带 border
  assert.ok(/画中画边框/.test(ed) && /pickBorder\('glass'\)/.test(ed) && /function pickBorder\(/.test(ed) && /setClipBorder\(project\.value/.test(ed), '必须有「画中画边框」按钮组并经 setClipBorder 写回（可撤销）');
  assert.ok(/se-ov-glass/.test(ed) && /se-glass-flow/.test(ed), '预览必须有流动玻璃光晕样式（se-ov-glass + se-glass-flow 动画）');
  // ⑤b 玻璃呼吸光跟着外形走（用户 2026-07-20「边框应该围着圆形而不是围着方形」）：
  //     裁剪视口（圆形/圆角/裁过的可见块）挂纯阴影款 se-ov-glass-vp（不带 border·防挤偏媒体 2px 破坏逐像素对齐），外层方框绝不再挂 se-ov-glass；
  //     导出侧亮环随帧时间 T 按 3.2s 周期呼吸（与预览同节奏·真渲染峰值/谷值验证在引擎 test_screencut）。
  assert.ok(/se-crop-vp" :class="\{ 'se-ov-glass-vp': ov\.glass \}"/.test(ed), '玻璃呼吸光必须挂裁剪视口（跟着视口 border-radius 走·围着圆/圆角/可见裁剪块）');
  assert.ok(/se-ov-glass-vp \{ box-shadow:/.test(ed) && /se-glass-flow-vp/.test(ed), '视口款呼吸光样式 se-ov-glass-vp + se-glass-flow-vp 动画必须存在');
  assert.ok(!/se-preview-overlay-crop"\s*\n?\s*:class="\{ 'se-ov-glass'/.test(ed), '外层方框绝不再挂 se-ov-glass（那正是围着方形的病根）');
  assert.ok(!/border:/.test((ed.match(/\.se-ov-glass-vp \{[^}]*\}/) || [''])[0]), 'se-ov-glass-vp 绝不带 border（视口 overflow:hidden+媒体按 padding-box 定位·border 会挤偏媒体 2px）');
  assert.ok(/\.se-ov-glass-vp::after/.test(ed) && /inset 0 0 0 1\.5px rgba\(10,26,64/.test(ed), '预览玻璃边要有 ::after 内勾线罩层（深色勾线浮于媒体之上·与导出「深色勾线」刻面同款·用户「质感和高级感」）');
  let p3 = T.addTrack(T.createProject(1280, 720), 'video');
  let q3 = T.addClip(p3.project, p3.trackId, { id: 'b', materialId: 'm0', start: 0, duration: 8, inPoint: 0 });
  const r3 = T.addTrack(q3, 'video');
  q3 = T.addClip(r3.project, r3.trackId, { id: 'ov-glass', materialId: 'm1', start: 1, duration: 3, inPoint: 0, border: 'glass' } as never);
  const plan3 = T.timelineExportPlanComposite(q3);
  const ovGlass = plan3.overlays.find((o: { source: number }) => o.source === plan3.materialIds.indexOf('m1')) as { border?: string };
  assert.strictEqual(ovGlass.border, 'glass', '上了玻璃边框的叠加层导出计划必须带 border（否则预览有、导出没有）');
});

test('录屏创作·一键成片前端入口（第四期 4.4+4.3 后台化）：剪辑器「🎬 一键成片」按钮→素材落盘成媒体 URL→/jobs 后台任务→轮询→逐步小结与成片落交付物', async () => {
  // 一键成片走后台任务（关页/刷新不丢）：前端逐条 studioUploadMaterial 落盘→studioStartOneclickJob 发起→轮询 studioGetJob→
  //   逐步 report 如实展示、成片进 opResults（下载/查看）；同步版 studioOneclick 与 /oneclick 路由已删（同一逻辑只留后台化一处）。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8');
  assert.ok(/studioStartOneclickJob/.test(api) && /studioGetJob/.test(api), 'api 必须有一键成片后台发起与轮询');
  assert.ok(!/studioOneclick\b/.test(api.replace(/studioStartOneclickJob|StudioOneclickStep|StudioOneclickResult/g, '')), '同步版 studioOneclick 必须删净（同一逻辑只留一处）');
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/async function doOneclick\(\)/.test(ed) && /@click="doOneclick"/.test(ed), '剪辑器必须有 doOneclick 并绑定「🎬 一键成片」按钮');
  assert.ok(/studioUploadMaterial\(/.test(ed), '必须先把素材逐条落盘成媒体 URL（后台任务要落盘路径）');
  assert.ok(/studioStartOneclickJob\(/.test(ed) && /read:\s*studioGetJob\b/.test(ed), '必须走后台任务（发起+轮询）');
  assert.ok(/kind: 'oneclick', list: studioListJobs/.test(ed) && /oneTracker\.restore\(\)/.test(ed), '打开剪辑器必须恢复在跑的一键成片任务（关页/刷新回来接着看·与图文成片同待遇）');
  assert.ok(/kind: 'asr'/.test(ed), '字幕轨时间轴必须作 asr 转写交引擎（字幕步配字幕·剪辑步剪停顿）');
  assert.ok(/oneReport\.value\s*=\s*rep/.test(ed) && /label: ui\('一键成片'\)/.test(ed), '逐步小结必须接住展示·成片落 opResults');
  const rt = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8');
  assert.ok(!/r\.post\('\/oneclick'/.test(rt), '同步版 /oneclick 路由必须删净（同一逻辑只留后台化一处）');
});

test('录屏创作·一键智能剪辑增强（用户 2026-07-19：自动加字幕+自动去口头禅+重点句自动配图/配视频·生成视频自动去声）全链接线', async () => {
  // 链：引擎 filler_auto_edl/parse_pick_highlights（引擎门禁）→ cli studio-autosub 带 filler_cuts + studio-pick-highlights 子命令 →
  //   后端 /pick-highlights 路由 + auto-subtitle 透传 fillerCuts → 前端 api studioPickHighlights →
  //   剪辑器 confirmAiCut 并行识别语音并把口头禅并入剪辑清单 → applyAiCut 先落字幕再应用剪辑（随剪辑前移对齐）→ runAutoHighlights 自动配图/配视频（mute 去声）。
  const fsr = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.ok(fsr.includes("'studio-pick-highlights'"), 'engine-run 子命令联合类型必须含 studio-pick-highlights');
  const cli = readCliSrc();
  assert.ok(/studio-pick-highlights/.test(cli) && /cmd_studio_pick_highlights/.test(cli), '引擎 cli 必须注册 studio-pick-highlights 子命令');
  assert.ok(/filler_cuts/.test(cli), 'studio-autosub 必须把口头禅剪切段 filler_cuts 一并带回');
  const rt = readStudioRoutesSrc();
  assert.ok(/r\.post\('\/pick-highlights'/.test(rt), '后端必须有 /pick-highlights 路由');
  assert.ok(/payload\.fillerCuts/.test(rt), 'auto-subtitle 路由必须把 fillerCuts 透传给前端');
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8');
  assert.ok(/studioPickHighlights/.test(api) && /\/api\/studio\/pick-highlights/.test(api), '前端 api 必须有 studioPickHighlights 打 /api/studio/pick-highlights');
  assert.ok(/fillerCuts/.test(api), '前端 api 必须接住 auto-subtitle 带回的 fillerCuts');
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/asrPromise/.test(ed), 'confirmAiCut 必须并行发起语音识别（自动字幕+口头禅检测）');
  assert.ok(/fillerSegs/.test(ed) && /asr\?\.fillerCuts/.test(ed), '口头禅剪切段必须并入剪辑清单一起应用');
  const applyFn = (ed.match(/function applyAiCut\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(applyFn && /addSubtitleTrack/.test(applyFn) && /applyEdlToTimeline/.test(applyFn), 'applyAiCut 必须先落字幕轨、再应用剪辑（字幕随剪辑前移对齐·不飘）');
  assert.ok(/runAutoHighlights/.test(ed), '应用后必须接力 runAutoHighlights（重点句自动配图/配视频）');
  assert.ok(/studioPickHighlights\(/.test(ed), '必须调 studioPickHighlights 挑重点句');
  const vidFn = (ed.match(/async function autoVideoAt[\s\S]*?\n\}/) || [''])[0];
  assert.ok(vidFn && /effects: \[\{ type: 'mute' \}\]/.test(vidFn), '自动生成的视频片段必须挂 mute（自动去声·不与原视频声音重叠）');
  assert.ok(/aiAutoNote/.test(ed), '面板必须显示自动配图/配视频的小结（诚实汇报哪步跳过）');
});

test('录屏创作·导出请求共用解析器·纯音频轨 parseAudios [1.18b]：字幕配音/配乐（{source,s,e,t}·无画面只混声）·source 越界/非整整条丢·非有限数整条丢·零时长丢·合法条四字段原样保留·脏值不炸', async () => {
  // 画中画合成 /timeline-export-composite 用它把前端来的「纯音频轨」（字幕一键配音、配乐等·无画面·只贡献声音）清洗干净后透给引擎混进成片音轨：
  //   每条 = {source（取自第几个素材·0基整数）, s,e（该音频内的秒）, t（落在成片里的出现时刻·字幕配音对齐它那句字幕）}。
  //   与叠加层/时间线段解析同源思路：source 越界/非整整条丢、任何字段非有限数整条丢、零时长（e-s<=0.02s）丢；合法条四字段原样带上（精细夹紧留给引擎）。
  const { parseAudios } = await import('../src/studio/routes.js');
  const one = { source: 1, s: 0, e: 4, t: 2 };
  assert.deepStrictEqual(parseAudios([one], 2), [one], '合法音频轨·四字段原样保留');
  assert.deepStrictEqual(parseAudios([{ ...one, source: 2 }], 2), [], 'source 越上界（>=srcCount）→整条丢');
  assert.deepStrictEqual(parseAudios([{ ...one, source: -1 }], 2), [], 'source 越下界（<0）→整条丢');
  assert.deepStrictEqual(parseAudios([{ ...one, source: 0.5 }], 2), [], 'source 非整数→整条丢（绝不指向不存在的素材）');
  assert.deepStrictEqual(parseAudios([{ ...one, t: NaN }], 2), [], '任何字段非有限数→整条丢（绝不透脏值）');
  assert.deepStrictEqual(parseAudios([{ ...one, e: 0 }], 2), [], '零/负时长（e-s<=0.02s）→丢（绝不混一段空声）');
  assert.deepStrictEqual(parseAudios([{ source: 1, s: 2, e: 2.01, t: 0 }], 2), [], '实长不足 0.02s→丢');
  assert.deepStrictEqual(parseAudios([one], 0), [], 'srcCount<=0（没素材）→[]');
  assert.deepStrictEqual(parseAudios('x', 2), [], '非数组→[]');
  assert.deepStrictEqual(parseAudios(null, 2), [], 'null→[]');
  assert.deepStrictEqual(parseAudios([[1, 0, 4, 2]], 2), [], '数组项（非对象）→丢（只认 {source,s,e,t} 对象）');
  assert.deepStrictEqual(parseAudios([null, 3, 'y', one], 2), [one], '混入脏项→只留合法条');
});

test('录屏创作·导出请求共用解析器·静态图源下标 parseImageSources [1.18c]：字幕一键配图落成的图片素材下标·只留 [0,srcCount) 整数·去重·越界/非法丢·非数组→[]（零回归全按视频）', async () => {
  // 画中画合成 /timeline-export-composite 用它把前端标记的「静态图素材下标」清洗干净后透给引擎：
  //   这些下标对应单张图片（无「时长」）——引擎 export_composite 跳过探测、-loop 1 -t 循环成定长视频流当画中画叠上。
  //   结构性脏值（越界/非整/重复）在这里先挡；精细的循环时长/夹紧留给引擎（防御纵深）。缺 imageSources 即 []＝全按视频素材（零回归）。
  const { parseImageSources } = await import('../src/studio/routes.js');
  assert.deepStrictEqual(parseImageSources([1], 3), [1], '合法下标·原样保留');
  assert.deepStrictEqual(parseImageSources([0, 2], 3), [0, 2], '多个合法下标·顺序保留');
  assert.deepStrictEqual(parseImageSources([3], 3), [], '越上界（>=srcCount）→丢');
  assert.deepStrictEqual(parseImageSources([-1], 3), [], '越下界（<0）→丢');
  assert.deepStrictEqual(parseImageSources([1.5], 3), [], '小数（非整数）→丢（不四舍五入·绝不把 1.5 误指到第 2 个素材·与 parseAudios/parseOverlays 同口径）');
  assert.deepStrictEqual(parseImageSources([1, 1, 1], 3), [1], '重复下标→去重（同一图源只标一次）');
  assert.deepStrictEqual(parseImageSources(['x', null, 2], 3), [2], '混入非法项→只留合法下标');
  assert.deepStrictEqual(parseImageSources([1], 0), [], 'srcCount<=0（没素材）→[]');
  assert.deepStrictEqual(parseImageSources('x', 3), [], '非数组→[]');
  assert.deepStrictEqual(parseImageSources(null, 3), [], 'null→[]（缺 imageSources·全按视频·零回归）');
});

test('录屏创作·导出请求共用解析器·智能海报背景下标 parsePosterSource [1.18d]：草稿参数一键生成的背景图·单个下标·只认 [0,srcCount) 整数·越界/非法/非数→undefined（缺则无海报·零回归）', async () => {
  // 画中画合成 /timeline-export-composite 用它把前端标记的「智能海报背景素材下标」清洗干净后透给引擎：
  //   这单个下标对应草稿参数一键按字幕/讲解生成的背景图——引擎 export_composite 把它当静态图垫到底面每段的黑边留白处（仅 contain 装框）。
  //   与 parseImageSources 同口径「绝不 Number() 强转」——宁可漏认脏值，也绝不把 null/''/false 悄悄变成下标 0 误指到某素材当海报。
  const { parsePosterSource } = await import('../src/studio/routes.js');
  assert.strictEqual(parsePosterSource(1, 3), 1, '合法下标·原样保留');
  assert.strictEqual(parsePosterSource(0, 3), 0, '下标 0 合法·保留（绝不把首个素材误当没配）');
  assert.strictEqual(parsePosterSource(3, 3), undefined, '越上界（>=srcCount）→undefined（无海报）');
  assert.strictEqual(parsePosterSource(-1, 3), undefined, '越下界（<0）→undefined');
  assert.strictEqual(parsePosterSource(1.5, 3), undefined, '小数（非整数）→undefined（不四舍五入误指·与 parseImageSources 同口径）');
  assert.strictEqual(parsePosterSource('1', 3), undefined, "字符串 '1'→undefined（绝不 Number() 强转·宁漏认不误指）");
  assert.strictEqual(parsePosterSource(true, 3), undefined, 'true→undefined（布尔绝不当下标 1）');
  assert.strictEqual(parsePosterSource(null, 3), undefined, 'null→undefined（缺海报·零回归）');
  assert.strictEqual(parsePosterSource(undefined, 3), undefined, 'undefined→undefined（没点海报·零回归）');
  assert.strictEqual(parsePosterSource(1, 0), undefined, 'srcCount<=0（没素材）→undefined');
});

test('录屏创作·导出请求共用解析器·画布/字幕/样式/JSON [1.17]：parseExportCanvas 正偶数+fit 白名单·parseExportCues 逐句 style 三轴齐全才带 + 自由位置 x/y(成对)/自由缩放 scale(正数) 附加转发不夹取·parseExportCueStyle 白名单·safeJsonParse 脏值退兜底·全不抛', async () => {
  const { parseExportCanvas, parseExportCues, parseExportCueStyle, safeJsonParse } = await import('../src/studio/routes.js');

  // —— 画布：宽高强转正偶数，fit 只认 cover/blur 其余 contain；<2 或非对象→undefined
  assert.deepStrictEqual(parseExportCanvas({ width: 720, height: 1280 }), { width: 720, height: 1280, fit: 'contain' }, '合法画布·默认 contain');
  assert.deepStrictEqual(parseExportCanvas({ width: 721, height: 1281 }), { width: 720, height: 1280, fit: 'contain' }, '奇数宽高→向下取偶（H.264 要偶数）');
  assert.deepStrictEqual(parseExportCanvas({ width: 100, height: 100, fit: 'cover' }), { width: 100, height: 100, fit: 'cover' }, 'fit=cover 保留');
  assert.deepStrictEqual(parseExportCanvas({ width: 100, height: 100, fit: 'blur' }), { width: 100, height: 100, fit: 'blur' }, 'fit=blur 保留');
  assert.deepStrictEqual(parseExportCanvas({ width: 100, height: 100, fit: 'weird' }), { width: 100, height: 100, fit: 'contain' }, 'fit 认不得→contain');
  assert.strictEqual(parseExportCanvas({ width: 0, height: 100 }), undefined, '宽 0→undefined（不产歪尺寸）');
  assert.strictEqual(parseExportCanvas({ width: 1, height: 100 }), undefined, '宽 <2→undefined');
  assert.strictEqual(parseExportCanvas(null), undefined, 'null→undefined');
  assert.strictEqual(parseExportCanvas('x'), undefined, '非对象→undefined');

  // —— 字幕：合法句保留；逐句 style 三轴（颜色/位置/字号）都在白名单才带，缺一轴当没给（该句用整片默认）
  assert.deepStrictEqual(parseExportCues([{ start: 2, end: 4, text: '第一句' }]), [{ start: 2, end: 4, text: '第一句' }], '合法句保留');
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '带样式', style: { color: 'yellow', pos: 'top', size: 'large' } }]),
    [{ start: 2, end: 4, text: '带样式', style: { color: 'yellow', pos: 'top', size: 'large' } }],
    '逐句 style 三轴齐全→带上',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '小字', style: { color: 'white', pos: 'bottom', size: 'xsmall' } }]),
    [{ start: 2, end: 4, text: '小字', style: { color: 'white', pos: 'bottom', size: 'xsmall' } }],
    '新增最小档 xsmall(小字) 必须被导出白名单放行（否则新建默认小字会被剥→导出退回常规＝所见非所得·用户 2026-07-18）',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '缺一轴', style: { color: 'yellow', pos: 'top' } }]),
    [{ start: 2, end: 4, text: '缺一轴' }],
    '逐句 style 缺字号→当没给·句子仍保留但不带 style（用整片默认）',
  );
  // —— 自由位置 x/y + 自由缩放 scale（用户 2026-07-18「字幕可在预览里拖动位置、拖四角缩放大小」）：在合法三档基础上附加转发·成对 x/y·正数 scale·脏值不透进引擎
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '拖到自由位置', style: { color: 'white', pos: 'bottom', size: 'normal', x: 0.25, y: 0.25 } }]),
    [{ start: 2, end: 4, text: '拖到自由位置', style: { color: 'white', pos: 'bottom', size: 'normal', x: 0.25, y: 0.25 } }],
    '自由位置 x/y 成对有限→随 style 转发（导出走 \\pos 与预览同位·所见即所得）',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '拖四角放大', style: { color: 'yellow', pos: 'top', size: 'large', scale: 1.8 } }]),
    [{ start: 2, end: 4, text: '拖四角放大', style: { color: 'yellow', pos: 'top', size: 'large', scale: 1.8 } }],
    '自由缩放 scale 有限正数→随 style 转发（导出走 \\fscx/\\fscy 与预览同大小）',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '又拖又放', style: { color: 'white', pos: 'bottom', size: 'normal', x: 0.75, y: 0.75, scale: 1.4 } }]),
    [{ start: 2, end: 4, text: '又拖又放', style: { color: 'white', pos: 'bottom', size: 'normal', x: 0.75, y: 0.75, scale: 1.4 } }],
    '自由位置 + 自由缩放并存→都转发',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '只有一半坐标', style: { color: 'white', pos: 'bottom', size: 'normal', x: 0.3 } }]),
    [{ start: 2, end: 4, text: '只有一半坐标', style: { color: 'white', pos: 'bottom', size: 'normal' } }],
    'x 有 y 无（不成对）→x/y 都不转发·三档 style 仍带（与前端/引擎「成对才认」一致）',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '缩放非正', style: { color: 'white', pos: 'bottom', size: 'normal', scale: 0 } }]),
    [{ start: 2, end: 4, text: '缩放非正', style: { color: 'white', pos: 'bottom', size: 'normal' } }],
    'scale=0（非正）→不转发·三档 style 仍带（绝不把脏倍率透进引擎）',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '坐标脏值', style: { color: 'white', pos: 'bottom', size: 'normal', x: 'a', y: null, scale: 'big' } }]),
    [{ start: 2, end: 4, text: '坐标脏值', style: { color: 'white', pos: 'bottom', size: 'normal' } }],
    'x/y/scale 非有限数→一律不转发·三档 style 仍带（脏值安全过滤）',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '越界坐标', style: { color: 'white', pos: 'bottom', size: 'normal', x: 1.5, y: -0.2, scale: 99 } }]),
    [{ start: 2, end: 4, text: '越界坐标', style: { color: 'white', pos: 'bottom', size: 'normal', x: 1.5, y: -0.2, scale: 99 } }],
    '越界 x/y/scale 原样转发（后端只放行有限值·不夹取）——夹到画面内/0.1..10 是引擎 normalize_subtitle_look 单一收口（同一逻辑只留一处）',
  );
  assert.deepStrictEqual(
    parseExportCues([{ start: 2, end: 4, text: '没三档只有坐标', style: { x: 0.5, y: 0.5, scale: 2 } }]),
    [{ start: 2, end: 4, text: '没三档只有坐标' }],
    'x/y/scale 不能单独成 style（缺合法三档→整条 style 都不带·坐标也随之丢·句子仍保留用整片默认）',
  );
  assert.strictEqual(parseExportCues([{ start: 2, end: 4, text: '   ' }]), undefined, '文本空白→丢·全丢则 undefined');
  assert.strictEqual(parseExportCues([{ start: 'a', end: 4, text: 'x' }]), undefined, '时间非数字→丢·全丢则 undefined');
  assert.strictEqual(parseExportCues([]), undefined, '空数组→undefined');
  assert.strictEqual(parseExportCues(null), undefined, 'null→undefined');

  // —— 整轨样式：颜色 white/yellow/black·位置 bottom/top 白名单，两轴都没有效→undefined
  assert.deepStrictEqual(parseExportCueStyle({ color: 'yellow', position: 'top' }), { color: 'yellow', position: 'top' }, '两轴都合法→都带');
  assert.deepStrictEqual(parseExportCueStyle({ color: 'yellow' }), { color: 'yellow' }, '只给合法颜色→只带颜色');
  assert.deepStrictEqual(parseExportCueStyle({ position: 'top' }), { position: 'top' }, '只给合法位置→只带位置');
  assert.strictEqual(parseExportCueStyle({ color: 'pink', position: 'middle' }), undefined, '两轴都认不得→undefined（引擎默认白字底部）');
  assert.strictEqual(parseExportCueStyle({}), undefined, '空对象→undefined');
  assert.strictEqual(parseExportCueStyle(null), undefined, 'null→undefined');

  // —— 安全 JSON 解析：空/坏一律退兜底，绝不抛
  assert.deepStrictEqual(safeJsonParse('[1,2]', []), [1, 2], '合法 JSON→解析出来');
  assert.deepStrictEqual(safeJsonParse('', []), [], '空串→兜底');
  assert.strictEqual(safeJsonParse(undefined, null), null, 'undefined→兜底');
  assert.deepStrictEqual(safeJsonParse('{坏 json', []), [], '坏 JSON→兜底（不抛）');
  assert.strictEqual(safeJsonParse('null', 'fb'), null, '字面 null 是合法 JSON→解析成 null（非兜底）');
});

test('录屏创作·智能能力探测 [2.1]：各用途「是否已配置」如实回布尔+人话提示·绝不泄密钥·对话推理只认真对话模型(光配生图不算)·视觉理解随对话·各功能开关据用途派生', () => {
  // 第二期「降级先行」的地基：前端据此把没配好用途的智能功能置灰、给诚实提示。本条钉死探测「诚实」：
  //   ①什么都没配→全不就绪、提示非空 ②配了对话模型→对话+视觉一起亮、智能理解/剪辑亮 ③只配生图→对话推理必须仍是「未就绪」（不许因 buildProviders 非空就误报）
  //   ④按用途逐个点亮 asr/voice/image/music→对应功能开关跟着亮 ⑤返回体绝不含任何密钥。
  const byKey = (caps: ReturnType<typeof studioCapabilities>, k: string) => caps.roles.find((r) => r.key === k)!;

  // —— 场景一：一个全新用户、什么模型都没配 ——
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studio-cap-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const U = 'wangstudio';

    let caps = studioCapabilities(models, U);
    // 六个用途都在、顺序稳定、每个都有非空 label/unlocks/hint（提示是给非专业用户看的诚实指引）
    assert.deepStrictEqual(caps.roles.map((r) => r.key), ['dialogue', 'vision', 'asr', 'voice', 'image', 'music'], '六用途齐全且顺序稳定');
    for (const r of caps.roles) {
      assert.ok(r.label && r.unlocks && r.hint, `${r.key} 必带非空 中文名/解锁说明/诚实提示`);
      assert.equal(r.ready, false, `什么都没配时 ${r.key} 必为未就绪`);
    }
    assert.equal(byKey(caps, 'vision').ridesOnDialogue, true, '视觉理解由对话模型兼任·如实标注 ridesOnDialogue');
    assert.deepStrictEqual(caps.features, { smartCover: false, smartSubtitle: false, smartUnderstand: false, smartEdit: false, narration: false, bgm: false }, '没配任何模型→所有智能功能开关全关');

    // —— 场景二：只配一个对话模型 ——
    models.upsertProvider(U, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-CHAT' });
    caps = studioCapabilities(models, U);
    assert.equal(byKey(caps, 'dialogue').ready, true, '配了对话模型→对话推理就绪');
    assert.equal(byKey(caps, 'vision').ready, true, '视觉理解随对话模型一起就绪（识图由它兼任）');
    assert.equal(caps.features.smartUnderstand, true, '智能理解跟着对话推理亮');
    assert.equal(caps.features.smartEdit, true, '智能剪辑跟着对话推理亮');
    // 其余用途没配→仍关（对话模型不该顺带点亮生图/语音/音乐）
    assert.equal(byKey(caps, 'image').ready, false, '没配生图→平面生图仍未就绪');
    assert.equal(byKey(caps, 'asr').ready, false, '没配语音识别→仍未就绪');
    assert.deepStrictEqual([caps.features.smartCover, caps.features.smartSubtitle, caps.features.narration, caps.features.bgm], [false, false, false, false], '只配对话→封面/字幕/解说/配乐仍全关');

    // 逐个点亮 语音识别 / 语音合成 / 音乐（各配一个用途模型）——功能开关应逐个跟亮，且不误伤别的
    const media = models.upsertProvider(U, { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-seed-asr-2.0', 'doubao-tts-2.0', 'suno-v4'], apiKey: 'KEY-MEDIA' });
    models.setRole(U, 'asr', media.id, 'doubao-seed-asr-2.0');
    caps = studioCapabilities(models, U);
    assert.equal(byKey(caps, 'asr').ready, true, '配了语音识别→就绪');
    assert.equal(caps.features.smartSubtitle, true, '从录音出字幕跟着语音识别亮');
    assert.equal(caps.features.narration, false, '还没配语音合成→智能解说仍关');

    models.setRole(U, 'voice', media.id, 'doubao-tts-2.0');
    models.setRole(U, 'music', media.id, 'suno-v4');
    caps = studioCapabilities(models, U);
    assert.equal(byKey(caps, 'voice').ready, true, '配了语音合成→就绪');
    assert.equal(byKey(caps, 'music').ready, true, '配了音乐→就绪');
    assert.deepStrictEqual([caps.features.narration, caps.features.bgm], [true, true], '解说配音/配乐跟着语音合成/音乐亮');

    // —— ⑤ 绝不泄密钥：整个返回体序列化后，不得出现任何 API Key 明文 ——
    const dump = JSON.stringify(caps);
    assert.equal(dump.includes('KEY-CHAT'), false, '返回体绝不含对话模型密钥');
    assert.equal(dump.includes('KEY-MEDIA'), false, '返回体绝不含媒体模型密钥');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }

  // —— 场景三（诚实红线）：只配了一张「生图」模型、没有对话模型 → 对话推理必须仍是「未就绪」 ——
  //    这正是不能用 buildProviders 非空来判对话的原因：光有生图模型也会让它「非空」，那样会把对话推理误报成已就绪。
  const appRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studio-cap2-'));
  try {
    const vault = new Vault(appRoot2);
    const models = new ModelStore(appRoot2, vault);
    const U = 'onlyimage';
    models.upsertProvider(U, { type: 'openai-compatible', name: '即梦生图', baseURL: 'https://img.example/v1', models: ['seedream'], apiKey: 'KEY-IMG' });
    const caps = studioCapabilities(models, U);
    assert.equal(byKey(caps, 'dialogue').ready, false, '只配生图模型→对话推理必须诚实地报「未就绪」（绝不因非空而误亮）');
    assert.equal(byKey(caps, 'vision').ready, false, '对话未就绪→视觉理解（随对话）也未就绪');
    assert.equal(byKey(caps, 'image').ready, true, '生图模型已配→平面生图就绪');
    assert.equal(caps.features.smartCover, true, '智能封面/海报跟着生图亮');
    assert.equal(caps.features.smartUnderstand, false, '没有对话模型→智能理解仍关');
    assert.equal(caps.features.smartEdit, false, '没有对话模型→智能剪辑仍关');
  } finally {
    fs.rmSync(appRoot2, { recursive: true, force: true });
  }
});

test('录屏创作·画布竖/横/方预设 canvasPresetSize：竖/横/方＝标准分辨率(缺省1080P·可选2K/4K·用户2026-07-18)·与源分辨率无关·source 保留原尺寸·脏源兜底1920×1080', async () => {
  // C「剪辑页可切竖版/横版 + 导出 1080P/2K/4K」的尺寸纯核（用户 2026-07-17 默认竖1080×1920/横1920×1080；2026-07-18 横竖版可选 2K/4K）：
  //   竖/横/方一律 16:9（方形1:1）标准画布、与源分辨率无关（源多大都装进这块标准画布导出），与主流剪辑软件一致；唯「原始」保留源真实尺寸。
  //   清晰度档决定短边像素：1080P=1080、2K=1440、4K=2160。宽高一律偶数（H.264/yuv420p 硬要求），脏/缺尺寸兜底 1920×1080 绝不出 0/NaN。
  const T = await import('../../frontend/src/utils/timeline.js');
  // ① 缺省档＝1080P（第4参不传·旧行为·零回归）：竖/横/方＝固定标准分辨率，喂什么源尺寸都一样（1280×720 源）
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 1280, 720), { width: 1920, height: 1080 }, '横版缺省＝标准1920×1080');
  assert.deepStrictEqual(T.canvasPresetSize('portrait', 1280, 720), { width: 1080, height: 1920 }, '竖版缺省＝标准1080×1920');
  assert.deepStrictEqual(T.canvasPresetSize('square', 1280, 720), { width: 1080, height: 1080 }, '方形缺省＝标准1080×1080');
  // 缺省档必须与显式 '1080' 一模一样（缺省＝1080P·零回归防线）
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 1280, 720), T.canvasPresetSize('landscape', 1280, 720, '1080'), '不传档＝显式1080P（横）');
  assert.deepStrictEqual(T.canvasPresetSize('portrait', 1280, 720), T.canvasPresetSize('portrait', 1280, 720, '1080'), '不传档＝显式1080P（竖）');
  // ② 2K 档（短边1440）：横2560×1440·竖1440×2560·方1440×1440
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 1280, 720, '2k'), { width: 2560, height: 1440 }, '横版2K＝2560×1440');
  assert.deepStrictEqual(T.canvasPresetSize('portrait', 1280, 720, '2k'), { width: 1440, height: 2560 }, '竖版2K＝1440×2560');
  assert.deepStrictEqual(T.canvasPresetSize('square', 1280, 720, '2k'), { width: 1440, height: 1440 }, '方形2K＝1440×1440');
  // ③ 4K 档（短边2160）：横3840×2160·竖2160×3840·方2160×2160
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 1280, 720, '4k'), { width: 3840, height: 2160 }, '横版4K＝3840×2160');
  assert.deepStrictEqual(T.canvasPresetSize('portrait', 1280, 720, '4k'), { width: 2160, height: 3840 }, '竖版4K＝2160×3840');
  assert.deepStrictEqual(T.canvasPresetSize('square', 1280, 720, '4k'), { width: 2160, height: 2160 }, '方形4K＝2160×2160');
  // 清晰度档与源分辨率无关：极小源要4K也给4K规格（放大到规格·细节仍是源的底子），4K源要1080也压到1080
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 640, 480, '4k'), { width: 3840, height: 2160 }, '小源→横版4K仍3840×2160（与源无关）');
  assert.deepStrictEqual(T.canvasPresetSize('portrait', 3840, 2160, '1080'), { width: 1080, height: 1920 }, '4K源→竖版1080P仍1080×1920');
  // 认不得的档兜底 1080P（绝不出 0/NaN/怪尺寸）
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 1280, 720, 'bogus' as never), { width: 1920, height: 1080 }, '乱档→兜底1080P');
  // 各档 × 各方向 宽高必偶数（H.264/yuv420p 硬要求）
  for (const tier of ['1080', '2k', '4k'] as const) {
    for (const kind of ['landscape', 'portrait', 'square'] as const) {
      const s = T.canvasPresetSize(kind, 1280, 720, tier);
      assert.strictEqual(s.width % 2, 0, `${kind}/${tier} 宽必偶数`);
      assert.strictEqual(s.height % 2, 0, `${kind}/${tier} 高必偶数`);
    }
  }
  // 换个源方向/尺寸仍得同一标准画布（与源分辨率无关·缺省1080P）——4K 竖版源、极小源都归到标准 1080p
  assert.deepStrictEqual(T.canvasPresetSize('portrait', 3840, 2160), { width: 1080, height: 1920 }, '4K源→竖版仍标准1080×1920');
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 640, 480), { width: 1920, height: 1080 }, '小源→横版仍标准1920×1080');
  assert.deepStrictEqual(T.canvasPresetSize('landscape', 720, 1280), { width: 1920, height: 1080 }, '竖版源→横版标准1920×1080');
  // 「原始」保留源真实尺寸·不吃清晰度档（传4K也返回源真尺寸·不放大到4K规格）
  assert.deepStrictEqual(T.canvasPresetSize('source', 1280, 720), { width: 1280, height: 720 }, 'source＝原尺寸');
  assert.deepStrictEqual(T.canvasPresetSize('source', 1280, 720, '4k'), { width: 1280, height: 720 }, 'source 无视清晰度档＝源真尺寸（绝不放大到4K）');
  assert.deepStrictEqual(T.canvasPresetSize('source', 1921, 1081), { width: 1920, height: 1080 }, 'source 奇数→夹偶数');
  // 脏源兜底 1920×1080（绝不 0/NaN 把 ffmpeg 逼崩）
  assert.deepStrictEqual(T.canvasPresetSize('source', 0, 0), { width: 1920, height: 1080 }, '脏源→兜底1920×1080');
  assert.deepStrictEqual(T.canvasPresetSize('source', Number.NaN, -5), { width: 1920, height: 1080 }, 'NaN/负→兜底');
  // 切竖版默认 2K（用户 2026-07-20「切换竖屏竖版的时候，清晰度默认切换到2K，画布分辨率 1440×2560」）：真切到竖版→2K；其余沿用当前档
  assert.strictEqual(T.PORTRAIT_DEFAULT_TIER, '2k', '竖版默认清晰度档＝2K（单一口径常量）');
  assert.strictEqual(T.canvasTierForKindSwitch('portrait', 'landscape', '1080'), '2k', '1080P 横版切竖版→默认 2K（1440×2560）');
  assert.strictEqual(T.canvasTierForKindSwitch('portrait', 'source', '1080'), '2k', '原始切竖版→默认 2K');
  assert.strictEqual(T.canvasTierForKindSwitch('portrait', 'portrait', '1080'), '1080', '本就在竖版再点竖版→沿用当前档（不抢用户手选的 1080P）');
  assert.strictEqual(T.canvasTierForKindSwitch('landscape', 'portrait', '2k'), '2k', '竖版切回横版→沿用当前档（2K 竖→2K 横·体验连贯）');
  assert.strictEqual(T.canvasTierForKindSwitch('square', 'landscape', '4k'), '4k', '横版切方形→沿用当前档');
  assert.deepStrictEqual(T.canvasPresetSize('portrait', 1280, 720, T.canvasTierForKindSwitch('portrait', 'landscape', '1080')), { width: 1440, height: 2560 }, '1080P 横版切竖版真落到 1440×2560');
  // 编辑器接线：两个竖版入口（取向按钮组 pickCanvasKind / 预览「竖屏」toggleVertical）都必须走同一口径 canvasTierForKindSwitch
  const ed2 = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/canvasTierForKindSwitch/.test(ed2), 'StudioEditor 必须引入 canvasTierForKindSwitch（竖版默认 2K 单一口径）');
  const pck = ed2.match(/function pickCanvasKind\(kind: CanvasKind\) \{[\s\S]*?\n\}/);
  assert.ok(pck && /canvasTierForKindSwitch\(kind, activeCanvasKind\.value, activeCanvasRes\.value\)/.test(pck[0]), '取向按钮组真切到竖版必须默认 2K（canvasTierForKindSwitch）');
  const tv2 = ed2.match(/function toggleVertical\(\) \{[\s\S]*?\n\}/);
  assert.ok(tv2 && /canvasTierForKindSwitch\('portrait', activeCanvasKind\.value, activeCanvasRes\.value\)/.test(tv2[0]), '预览「竖屏」一键真切到竖版必须默认 2K（同一口径）');
});

test('录屏创作·切画布 setCanvas：出新项目·画布宽高夹偶数+fit·背景与轨道原样带过·纯不可变（撑撤销/重做）', async () => {
  // 切竖/横版是一次可撤销的编辑：入旧项目、出新项目，只换 canvas 的宽高与 fit，轨道/背景纹丝不动。
  //   任何就地改原项目的写法当场违背领域模型地基。改前必红：timeline.ts 尚无 setCanvas。
  const T = await import('../../frontend/src/utils/timeline.js');
  const r = T.addTrack(T.createProject(1280, 720, '#123456'), 'video');
  const p0 = T.addClip(r.project, r.trackId, { id: 'c', materialId: 'm', start: 0, duration: 5, inPoint: 0 });
  const p1 = T.setCanvas(p0, 721, 1281, 'cover');
  assert.strictEqual(p1.canvas.width, 720, '宽夹成偶数720');
  assert.strictEqual(p1.canvas.height, 1280, '高夹成偶数1280');
  assert.strictEqual(p1.canvas.fit, 'cover', 'fit=cover');
  assert.strictEqual(p1.canvas.background, '#123456', '背景原样带过');
  assert.strictEqual(p1.tracks, p0.tracks, '轨道数组原样带过（切画布没动轨道·同引用）');
  assert.strictEqual(p0.canvas.width, 1280, '原项目画布宽不变（纯不可变）');
  assert.notStrictEqual(p1, p0, '返回的是新项目对象');
  assert.strictEqual(T.setCanvas(p0, 720, 1280, 'zzz' as any).canvas.fit, 'contain', '未知fit→兜底contain');
});

test('录屏创作·时间线·可编辑字幕轨 addSubtitleTrack/setClipText/subtitleCues：ASR 逐句→text 轨可编辑片段·空/倒挂/空文字丢弃·改字纯不可变·导出按起点排序提取', async () => {
  // C「一键自动字幕→在视频轨下方生成可编辑字幕轨·多图层·点击可编辑」+ E「所有修改都在编辑器里加可编辑图层·不重新生成新视频」的领域地基（纯逻辑·零 DOM）。
  //   字幕段＝ kind:'text' 轨上的 Clip（复用同一套 move/trim/split/delete 编辑·绝不另造一套逻辑），多带一个可选 text 字段。
  //   addSubtitleTrack：把 ASR 逐句 cue 建成一条 text 轨；setClipText：改某段文字（纯不可变·撑撤销）；subtitleCues：导出烧字幕时按起点升序提取。
  //   改前必红：timeline.ts 尚无这三个函数、Clip 尚无 text 字段时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');

  // —— addSubtitleTrack：ASR 逐句 → 可编辑字幕轨 ——
  const p0 = T.createProject(1280, 720);
  const built = T.addSubtitleTrack(p0, [
    { start: 0, end: 2, text: '大家好' },
    { start: 2, end: 4.5, text: '  今天讲录屏  ' }, // 前后空格须 trim
    { start: 5, end: 5, text: '零时长丢弃' },        // 时长<=0 丢弃
    { start: 6, end: 8, text: '   ' },               // 空文字丢弃
    { start: 9, end: 8, text: '倒挂丢弃' },          // end<start 丢弃
    { start: -1, end: 1, text: '负起点夹0' },        // start 夹到 >=0
  ]);
  const trk = built.project.tracks.find((t) => t.id === built.trackId);
  assert.ok(trk, '应当能按创建时返回的 ID 找到字幕轨');
  assert.strictEqual(trk.kind, 'text', '新建的是 text（字幕）轨');
  assert.strictEqual(trk.clips.length, 3, '只留 3 段有效字幕（零时长/空文字/倒挂全丢弃）');
  assert.strictEqual(trk.clips[0].text, '大家好', '第一句文字');
  assert.strictEqual(trk.clips[1].text, '今天讲录屏', '第二句 trim 掉前后空格');
  assert.strictEqual(trk.clips[0].start, 0, '第一句起点0');
  assert.strictEqual(trk.clips[0].duration, 2, '第一句时长2');
  assert.strictEqual(trk.clips[1].start, 2, '第二句起点2');
  assert.strictEqual(trk.clips[1].duration, 2.5, '第二句时长2.5');
  assert.strictEqual(trk.clips[0].inPoint, 0, '字幕段 inPoint 恒0（不从素材取帧）');
  assert.strictEqual(trk.clips[0].materialId, '', '字幕段不引用视频素材（materialId 空）');
  assert.deepStrictEqual(trk.clips[0].style, { color: 'white', pos: 'bottom', size: 'xsmall' }, '新建字幕出厂＝小字(xsmall·用户 2026-07-18「添加的所有字幕默认是小字」·显式记故存得住)');
  const neg = trk.clips[2];
  assert.strictEqual(neg.start, 0, '负起点夹到0');
  assert.strictEqual(neg.duration, 1, '负起点段时长1（end 1 − clampedStart 0）');
  assert.strictEqual(p0.tracks.length, 0, '原项目纹丝不动（纯不可变·没被塞轨）');

  // 字幕段复用同一套时间线编辑（moveClip 改时间·不必另造一套「拖动字幕」）
  const moved = T.moveClip(built.project, trk.clips[0].id, 3);
  const mtrk = moved.tracks.find((t) => t.id === built.trackId);
  assert.ok(mtrk, '应当能按创建时返回的 ID 找到字幕轨');
  assert.strictEqual(mtrk.clips[0].start, 3, '字幕段能被 moveClip 平移（点击拖动即改时间·复用时间线编辑）');

  // —— setClipText：改某段文字（纯不可变）——
  const edited = T.setClipText(built.project, trk.clips[0].id, '各位好');
  const etrk = edited.tracks.find((t) => t.id === built.trackId);
  assert.ok(etrk, '应当能按创建时返回的 ID 找到字幕轨');
  assert.strictEqual(etrk.clips[0].text, '各位好', '改成新文字');
  assert.strictEqual(trk.clips[0].text, '大家好', '原项目那段文字不变（纯不可变·撑撤销）');
  assert.notStrictEqual(edited, built.project, '返回新项目对象');
  assert.strictEqual(T.setClipText(built.project, '不存在', 'x'), built.project, '改不存在的段→原样返回同引用');

  // —— subtitleCues：导出时按起点升序提取（跳过空文字/零时长）——
  const cues = T.subtitleCues(built.project);
  const XS = { color: 'white', pos: 'bottom', size: 'xsmall' }; // 新建字幕出厂＝小字(xsmall·非默认)→逐句 cue 带上外观（用户 2026-07-18）
  assert.deepStrictEqual(
    cues,
    [
      { start: 0, end: 2, text: '大家好', style: XS },
      { start: 0, end: 1, text: '负起点夹0', style: XS },
      { start: 2, end: 4.5, text: '今天讲录屏', style: XS },
    ],
    '按起点升序提取字幕 cue（新建默认小字·逐句带 xsmall 外观·同起点保持稳定序·供导出烧字幕）',
  );
  assert.deepStrictEqual(T.subtitleCues(p0), [], '没有字幕轨→空（绝不产假 cue）');
  assert.deepStrictEqual(T.subtitleCues(T.addTrack(p0, 'video').project), [], '只有视频轨→空');
});

test('录屏创作·时间线·字幕轨在编辑器里「可读·可建·可叠预览」的纯核：clipLabel 显真字幕文字不漏 text 枚举·addTextClip 手动新建就近落同一条字幕轨·activeSubtitleAt 供预览叠字', async () => {
  // 「时间线上每段可点选、改文字」要求：① 字幕段在轨上显示的是它的文字（不是裸露的 'text' 英文枚举）；
  //   ② 有一条手动「添加文字」的路（新建就近落到同一条字幕轨、不每点一次多开一条轨）；③ 预览按播放头叠出当前该显示的那句字幕（纯 DOM 叠加·非烧录）。
  //   全是纯函数、零 DOM——改前必红：timeline.ts 尚无 trackKindLabel / clipLabel / addTextClip / activeSubtitleAt。
  const T = await import('../../frontend/src/utils/timeline.js');

  // —— trackKindLabel：轨/段类型 → 人话（text 必须叫「字幕」，绝不把内部英文枚举漏给用户）——
  assert.strictEqual(T.trackKindLabel('video'), '视频');
  assert.strictEqual(T.trackKindLabel('audio'), '音频');
  assert.strictEqual(T.trackKindLabel('text'), '字幕');
  assert.strictEqual(T.trackKindLabel('sticker'), '贴纸');
  assert.strictEqual(T.trackKindLabel('未知' as any), '未知', '认不出的类型原样带回·绝不崩');

  // —— clipKindLabel：轨/段类型人话，但「视频轨上的图片素材段」要显「图片」而非「视频」（用户 2026-07-18）——
  assert.strictEqual(T.clipKindLabel('video', 'image'), '图片', '视频轨上引用图片素材的段→显「图片」（图片作叠加落在视频轨·类型该是图片）');
  assert.strictEqual(T.clipKindLabel('video', 'video'), '视频', '视频轨+视频素材→「视频」');
  assert.strictEqual(T.clipKindLabel('video', undefined), '视频', '查不到素材类型→按轨道类型显「视频」（零回归·老工程一字不变）');
  assert.strictEqual(T.clipKindLabel('video'), '视频', '省略素材类型→按轨道类型显「视频」');
  assert.strictEqual(T.clipKindLabel('audio', 'audio'), '音频', '音频轨→「音频」（素材类型不影响非视频轨）');
  assert.strictEqual(T.clipKindLabel('text', undefined), '字幕', '字幕轨→「字幕」');

  // —— clipLabel：字幕段显示它的真文字；空文字给占位（仍可见可点）；非字幕段显类型人话（图片段显「图片」）——
  assert.strictEqual(T.clipLabel('text', { id: 'a', materialId: '', start: 0, duration: 2, inPoint: 0, text: '大家好' }), '大家好', '字幕段显示真文字·不是 text 枚举');
  assert.strictEqual(T.clipLabel('text', { id: 'a', materialId: '', start: 0, duration: 2, inPoint: 0, text: '   ' }), '（空字幕）', '空文字给占位·仍可见可点');
  assert.strictEqual(T.clipLabel('text', { id: 'a', materialId: '', start: 0, duration: 2, inPoint: 0 }), '（空字幕）', '没 text 字段也占位·不显 undefined');
  assert.strictEqual(T.clipLabel('video', { id: 'v', materialId: 'm', start: 0, duration: 5, inPoint: 0 }), '视频', '视频段显「视频」（省略素材类型·按轨道显）');
  assert.strictEqual(T.clipLabel('video', { id: 'i', materialId: 'mi', start: 0, duration: 5, inPoint: 0 }, 'image'), '图片', '视频轨上的图片素材段→标签显「图片」不是「视频」（用户 2026-07-18）');
  assert.strictEqual(T.clipLabel('video', { id: 'v', materialId: 'm', start: 0, duration: 5, inPoint: 0 }, 'video'), '视频', '视频轨+视频素材段→仍显「视频」');

  // —— addTextClip：手动新建一段文字，就近落到同一条字幕轨（没有才新建一条）——
  const p0 = T.createProject(1280, 720);
  const a1 = T.addTextClip(p0, 3, 2, '第一段');
  const textTracks1 = a1.project.tracks.filter((t: any) => t.kind === 'text');
  assert.strictEqual(textTracks1.length, 1, '首次新建→建一条字幕轨');
  const t1 = textTracks1[0];
  assert.strictEqual(t1.clips.length, 1);
  assert.strictEqual(t1.clips[0].text, '第一段');
  assert.strictEqual(t1.clips[0].start, 3);
  assert.strictEqual(t1.clips[0].duration, 2);
  assert.strictEqual(t1.clips[0].inPoint, 0, '字幕段 inPoint 恒0');
  assert.strictEqual(t1.clips[0].materialId, '', '字幕段不引用素材');
  assert.deepStrictEqual(t1.clips[0].style, { color: 'white', pos: 'bottom', size: 'xsmall' }, '手动新建字幕出厂＝小字(xsmall·用户 2026-07-18)·显式带 style 存得住');
  assert.strictEqual(t1.clips[0].id, a1.clipId, '返回新建段的 id 供界面选中');
  assert.strictEqual(p0.tracks.length, 0, '原项目纹丝不动（纯不可变）');

  const a2 = T.addTextClip(a1.project, 6, 2, '第二段');
  const textTracks2 = a2.project.tracks.filter((t: any) => t.kind === 'text');
  assert.strictEqual(textTracks2.length, 1, '再次新建→仍落同一条字幕轨·不每点一次多开一条');
  assert.strictEqual(textTracks2[0].clips.length, 2, '同一条轨上现有两段');
  assert.notStrictEqual(a2.clipId, a1.clipId, '两段 id 不同（删了再加也不撞·撑撤销/重做）');

  const aNeg = T.addTextClip(p0, -5, 0, '兜底');
  const negClip = requiredTextTrack(aNeg.project).clips[0];
  assert.strictEqual(negClip.start, 0, '负起点夹到0');
  assert.ok(negClip.duration > 0, '非正时长给个可见的正时长兜底（手动新建至少看得见）');

  // —— activeSubtitleAt：预览按播放头叠出「此刻该显示的那句字幕」（顶层字幕轨优先·区间左闭右开）——
  const built = T.addSubtitleTrack(p0, [
    { start: 0, end: 2, text: '第一句' },
    { start: 2, end: 4, text: '第二句' },
  ]).project;
  assert.strictEqual(T.activeSubtitleAt(built, 1), '第一句', '播放头在[0,2)→第一句');
  assert.strictEqual(T.activeSubtitleAt(built, 2), '第二句', '边界2属于第二句（左闭右开·不双叠）');
  assert.strictEqual(T.activeSubtitleAt(built, 3.9), '第二句');
  assert.strictEqual(T.activeSubtitleAt(built, 4), '', '越过末尾→无字幕（不硬拖着上一句）');
  assert.strictEqual(T.activeSubtitleAt(built, 10), '', '空档→空串');
  assert.strictEqual(T.activeSubtitleAt(p0, 1), '', '没有字幕轨→空串（预览不叠）');
});

test('录屏创作·智能海报标题→清晰可编辑的顶部大字：addTitleCardClip 复用 addTextClip 落字幕轨并套「靠上·大字」外观·空标题不建段·纯不可变', async () => {
  // 用户 2026-07-17：AI 通读全片凝练出的主标题原本只烧进海报图（生图模型画中文常发糊·用户未必认得清）。
  //   这里给一条「把标题做成清晰大字」的路：addTitleCardClip 把标题做成普通字幕段（靠上·大字）——
  //   预览实时叠字、导出走 libass + 内置开源字体清晰烧录，绝不发糊。它必须复用既有 addTextClip + setClipSubtitleStyle（同一逻辑只留一处·绝不另造）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const p0 = T.createProject(1080, 1920); // 竖版画布（用户主场景：竖屏画布铺横屏录像·上下留白·标题落上方留白处最贴合）

  const r = T.addTitleCardClip(p0, '  三步搞定私域增长  ', 30);
  const textTracks = r.project.tracks.filter((t: any) => t.kind === 'text');
  assert.strictEqual(textTracks.length, 1, '落到一条字幕轨（复用 addTextClip·没有才新建）');
  const clip = textTracks[0].clips[0];
  assert.strictEqual(clip.id, r.clipId, '返回新段 id 供界面选中');
  assert.strictEqual(clip.text, '三步搞定私域增长', '标题文字已 trim·原样落段');
  assert.strictEqual(clip.start, 0, '标题从片头起（start 恒 0）');
  assert.strictEqual(clip.duration, 30, '默认铺满调用方给的整条时间线总长');
  const style = T.clipSubtitleStyle(clip);
  assert.strictEqual(style.pos, 'top', '标题外观＝靠上（顶部大字·贴合海报标题位）');
  assert.strictEqual(style.size, 'large', '标题外观＝大字');
  assert.strictEqual(p0.tracks.length, 0, '原项目纹丝不动（纯不可变）');

  // 空/纯空白标题 → 不建段（绝不建空标题），返回原项目同引用 + 空 clipId
  const empty = T.addTitleCardClip(p0, '   ', 30);
  assert.strictEqual(empty.clipId, '', '空标题→空 clipId');
  assert.strictEqual(empty.project, p0, '空标题→原项目同引用·不建段');

  // 非正/非有限时长 → 由 addTextClip 兜底成可见时长（标题至少看得见）
  const fb = T.addTitleCardClip(p0, '标题', 0);
  const fbClip = requiredTextTrack(fb.project).clips[0];
  assert.ok(fbClip.duration > 0, '非正时长→兜底成可见的正时长');
});

test('录屏创作·剪辑器字幕轨 UI 接线：时间线段显真文字·预览按播放头逐句叠字·「字幕」工具一键加字幕段·属性面板改字幕文字（预览实时叠字·导出真烧进成片）', () => {
  // 把上面几个纯核真正接进剪辑器界面（否则纯函数写了也是白写）：
  //   ① 时间线上的段标签走 clipLabel(track.kind, clip)——字幕段显真文字、不再漏 'text' 英文枚举；
  //   ② 预览区按播放头 activeSubtitleCuesAt 叠出当前该显示的字幕（顶部标题+底部字幕可同框并存·纯 DOM 叠加·非烧录·各按自己的颜色/位置/字号·所见即所得的编辑态）；
  //   ③ 左栏「字幕」工具（原「文本」·已改名）有「添加一段字幕」一键在播放头新建字幕段（addTextClip·就近落同一条字幕轨）并选中；
  //   ④ 属性面板对字幕段给「字幕文字」文本框（applyText→setClipText·可撤销），且字幕段不显「素材入点」（它不从素材取帧）；
  //   ⑤ 诚实闭环：字幕既在预览实时显示、也真烧进导出成片（这条链已打通）——写进界面里，如实说明、绝不夸大也绝不再标「下一步」。
  //   改前必红：StudioEditor.vue 尚未 import/接这四个纯核、尚无预览叠字层与加字幕按钮时本条必红。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 引入四个纯核（缺一即 TS 编译不过·等于没接）
  assert.ok(/import\s+\{[^}]*clipLabel[^}]*\}\s+from\s+['"](\.\.\/)+utils\/timeline['"]/.test(ed), '必须从 timeline 引入 clipLabel（T53 拆分后随 StudioTimeline 子件引入故路径按 (../)+ 放宽）');
  assert.ok(/import\s+\{[^}]*clipKindLabel[^}]*\}\s+from\s+['"](\.\.\/)+utils\/timeline['"]/.test(ed), '必须引入 clipKindLabel（属性面板头把「视频轨上的图片段」显「图片」·用户 2026-07-18·T53 拆分后随 StudioPropsPanel 引入故路径按 (../)+ 放宽）');
  assert.ok(/import\s+\{[^}]*addTextClip[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '必须引入 addTextClip');
  assert.ok(/import\s+\{[^}]*activeSubtitleCuesAt[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '必须引入 activeSubtitleCuesAt（预览按播放头逐句取词·顶部/底部可同框并存·各带其外观）');
  assert.ok(/import\s+\{[^}]*setClipText[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '必须引入 setClipText（改字幕文字复用领域模型·不另造一套）');

  // ① 时间线段标签走 clipLabel（字幕段显真文字·图片段显「图片」），旧的裸 track.kind 三元判死掉
  assert.ok(/clipLabel\(\s*track\.kind\s*,\s*clip\s*,\s*clipMaterialKind\(\s*clip\s*\)\s*\)/.test(ed), '时间线段标签必须走 clipLabel(track.kind, clip, clipMaterialKind(clip))——字幕段显真文字·视频轨上的图片段显「图片」不显「视频」（用户 2026-07-18）');
  assert.ok(!/track\.kind === 'video' \? '视频' : track\.kind/.test(ed), '旧的裸 track.kind 三元（会把 text 漏成英文枚举）必须删掉');

  // ② 预览按播放头逐句叠字（activeSubCues 计算属性 + 预览区 v-for 叠加 DOM·顶部/底部可同框·按每句自己的颜色/位置/字号渲染）
  assert.ok(/activeSubtitleCuesAt\(\s*project\.value\s*,\s*playhead\.value\s*\)/.test(ed), '必须有按播放头取当前字幕的计算（activeSubtitleCuesAt(project, playhead)·顶部/底部可同框·各带其外观）');
  assert.ok(/se-subtitle/.test(ed), '预览区必须有字幕叠加层（se-subtitle*）');
  assert.ok(/v-for="cue in activeSubCues"[\s\S]{0,1400}\{\{\s*cue\.text\s*\}\}/.test(ed), '按播放头逐句叠、把每句 cue.text 渲染在预览上（v-for·顶部/底部可同框·自由定位可并存·按每句自己的 color/pos 类名 + 有效字号内联字号 + 可拖可缩把手）');

  // ③ 左栏「字幕」工具（原「文本」·用户 2026-07-16 改名）：一键在播放头加字幕段并选中
  assert.ok(/activeTool === '字幕'/.test(ed), '左栏必须为「字幕」工具单开一支（原「文本」·已改名）');
  assert.ok(/添加一段字幕|添加字幕/.test(ed), '「字幕」工具里必须有「添加一段字幕」按钮');
  assert.ok(/function addTextAtPlayhead/.test(ed), '必须有 addTextAtPlayhead 发起新建');
  assert.ok(/addTextClip\(\s*project\.value\s*,\s*playhead\.value/.test(ed), '新建字幕段必须落在播放头处（addTextClip(project, playhead, …)）');

  // ④ 属性面板：字幕段给「字幕文字」框，且不显「素材入点」
  assert.ok(/selectedTrackKind/.test(ed), '必须有 selectedTrackKind 判定选中段是不是字幕段');
  assert.ok(/字幕文字/.test(ed), '属性面板必须有「字幕文字」输入');
  assert.ok(/function applyText/.test(ed), '必须有 applyText 落定改字');
  assert.ok(/setClipText\(\s*project\.value/.test(ed), 'applyText 必须走 setClipText（可撤销·复用领域模型）');
  assert.ok(/selectedTrackKind[\s\S]{0,40}!==\s*'text'[\s\S]{0,400}素材入点|素材入点[\s\S]{0,400}selectedTrackKind[\s\S]{0,40}!==\s*'text'/.test(ed), '「素材入点」必须只对非字幕段显示（字幕段不从素材取帧·别摆没用的框）');

  // ⑤ 诚实闭环：字幕在预览实时叠字、导出时也真烧进成片画面（链已打通·如实说明·不再标「下一步」）
  assert.ok(/预览[\s\S]{0,80}(实时|叠|显示)[\s\S]{0,200}导出[\s\S]{0,40}烧进[\s\S]{0,20}(画面|成片)/.test(ed), '界面必须如实说明：字幕在预览实时显示、导出时也烧进成片画面（闭环已打通·绝不再标「下一步」误导）');
});

test('录屏创作·导出叠字重映射纯核 exportSubtitleCues：字幕从「时间线绝对秒」搬到「导出成片(压缩后)秒」，跨空档/多片段/裁段都对得上画面', async () => {
  // 导出会按视频片段先后拼接、抹掉片段之间的空档——字幕若还按时间线原始秒烧，就会整体对不上画面。
  //   这一步把每句字幕和每个视频片段的时间线区间求交集，交集部分按「该片段在成片里的起点(前面片段时长之和)+片内偏移」落到压缩时间。
  //   落在空档、或没有任何视频片段覆盖的字幕部分不进成片（那里根本没画面）。这是烧字幕能对上的命门，必须纯函数单测钉死。
  //   改前必红：timeline.ts 尚无 exportSubtitleCues 时本条必红。
  const { createProject, addTrack, addClip, addSubtitleTrack, exportSubtitleCues } = await import('../../frontend/src/utils/timeline.js');

  // 造一个「两段视频、中间有空档」的工程：clip1 时间线 [0,5]、clip2 时间线 [10,15]（compacted 后 clip2 落在成片 [5,10]）。
  let p = createProject(1280, 720);
  const vtAdded = addTrack(p, 'video');
  p = vtAdded.project;
  const vtId = vtAdded.trackId;
  p = addClip(p, vtId, { id: 'clip-0', materialId: 'm', start: 0, duration: 5, inPoint: 0 });
  p = addClip(p, vtId, { id: 'clip-1', materialId: 'm', start: 10, duration: 5, inPoint: 0 });

  // 字幕：A 落在 clip1 内 [2,4]；B 落在 clip2 内(时间线 11~13)；C 跨空档 [3,12]；D 整段落在空档 [6,8]。
  const cues = [
    { start: 2, end: 4, text: 'A' },
    { start: 11, end: 13, text: 'B' },
    { start: 3, end: 12, text: 'C' },
    { start: 6, end: 8, text: 'D' },
  ];
  p = addSubtitleTrack(p, cues).project;

  const out = exportSubtitleCues(p);
  // 期望（压缩时间·秒）：
  //   A: clip1 内 → [2,4]
  //   B: clip2 内 时间线[11,13] → 成片 5+(11-10)=6 .. 5+(13-10)=8 → [6,8]
  //   C: 跨两段 → clip1 交集[3,5]→[3,5]；clip2 交集[10,12]→[5,7]；空档部分丢
  //   D: 全在空档 → 不产出
  const norm = out.map((c: any) => [Number(c.start.toFixed(3)), Number(c.end.toFixed(3)), c.text]);
  const has = (s: number, e: number, t: string) => norm.some((r: any[]) => Math.abs(r[0] - s) < 1e-6 && Math.abs(r[1] - e) < 1e-6 && r[2] === t);
  assert.ok(has(2, 4, 'A'), 'A 应在成片 [2,4]');
  assert.ok(has(6, 8, 'B'), 'B 应重映射到成片 [6,8]（空档被压掉）');
  assert.ok(has(3, 5, 'C'), 'C 跨段第一片应落成片 [3,5]');
  assert.ok(has(5, 7, 'C'), 'C 跨段第二片应落成片 [5,7]（clip2 段内）');
  assert.ok(!norm.some((r: any[]) => r[2] === 'D'), 'D 整段落在空档、成片里没有对应画面，绝不产出（不烧无处安放的字幕）');
  // 升序、且都是正长度
  for (let i = 0; i < out.length; i++) assert.ok(out[i].end - out[i].start > 0, '每条导出 cue 必须正长度');
  for (let i = 1; i < out.length; i++) assert.ok(out[i].start >= out[i - 1].start - 1e-9, '导出 cue 必须按起点升序');

  // 无视频轨 / 无字幕轨都返回空（绝不产假 cue）
  const noVid = { id: 'x', canvas: { width: 100, height: 100 }, tracks: [{ id: 't', kind: 'text', clips: [{ id: 't-1', materialId: '', start: 0, duration: 2, inPoint: 0, text: '孤字幕' }] }] } as any;
  assert.deepEqual(exportSubtitleCues(noVid), [], '没有视频轨时导出叠字为空（没画面可叠）');
  const noText = exportSubtitleCues(createProject(100, 100));
  assert.deepEqual(noText, [], '没有字幕轨时导出叠字为空');
});

test('录屏创作·逐句字幕外观(颜色/位置/字号·主流剪辑式单独调)纯核：setClipSubtitleStyle 逐轴改·改回默认自动去掉 style 字段·applySubtitleStyleToAll 一键套全部·activeSubtitleCueAt 带外观·exportSubtitleCues 逐句带 style·存档往返一句外观不丢', async () => {
  // 用户需求：字幕不是「整条统一」颜色/位置/字号，而是**每一句都能单独调**（主流剪辑式所见即所得），一键还能套用到全部。
  //   命门：①逐句独立——改一句绝不牵连别句；②改回默认（白/底/常规）时连 style 字段一起去掉（保持旧工程 JSON 纯净·往返无损·零回归）；
  //   ③导出/预览逐句带上各自外观（真烧进画面·预览按同一套渲染）；④字号缩放与引擎百分比同一套（60/80/100/140·四档，绝不各调各的）；⑤存档往返一句外观都不丢。
  //   改前必红：timeline 的 setClipSubtitleStyle/applySubtitleStyleToAll/activeSubtitleCueAt/逐句 style 携带、以及 doc 保住 Clip.style 任一没做，本条即红。
  const T = await import('../../frontend/src/utils/timeline.js');
  const D = await import('../../frontend/src/utils/studio-project-doc.js');
  const {
    createProject, addTrack, addClip, addSubtitleTrack, exportSubtitleCues,
    setClipSubtitleStyle, setClipSubtitlePos, setClipSubtitleScale, applySubtitleStyleToAll, activeSubtitleCueAt,
    clipSubtitleStyle, isDefaultSubtitleStyle, normalizeSubtitleStyle,
    DEFAULT_SUBTITLE_STYLE, NEW_SUBTITLE_STYLE, SUBTITLE_SIZE_SCALE,
  } = T;

  // 缺省口径与引擎同：白/底/常规（旧工程缺字段兜底·绝不改）；字号缩放四档 xsmall 0.6 / small 0.8 / normal 1 / large 1.4（＝引擎 SUBTITLE_SIZE_PCT 60/80/100/140 同一套·预览 CSS 与烧片百分比绝不漂移）
  assert.deepStrictEqual(DEFAULT_SUBTITLE_STYLE, { color: 'white', pos: 'bottom', size: 'normal' }, '字幕缺省＝白/底/常规（旧工程缺字段兜底·与引擎 _DEFAULT_LOOK 同口径·绝不能改成 xsmall 否则悄悄缩小历史字幕）');
  assert.deepStrictEqual(NEW_SUBTITLE_STYLE, { color: 'white', pos: 'bottom', size: 'xsmall' }, '新建字幕出厂＝白/底/小字(xsmall)·用户 2026-07-18「添加的所有字幕默认是小字」·与缺省兜底(normal)分开');
  assert.deepStrictEqual(SUBTITLE_SIZE_SCALE, { xsmall: 0.6, small: 0.8, normal: 1, large: 1.4 }, '字号缩放必须与引擎百分比同一套（60/80/100/140·四档）');

  // 造一个视频轨 + 字幕轨(两句)
  let p = createProject(1280, 720);
  const vt = addTrack(p, 'video');
  p = addClip(vt.project, vt.trackId, { id: 'v0', materialId: 'm', start: 0, duration: 10, inPoint: 0 });
  p = addSubtitleTrack(p, [{ start: 1, end: 3, text: '第一句' }, { start: 4, end: 6, text: '第二句' }]).project;
  const textTrack0 = requiredTextTrack(p);
  const [c0, c1] = textTrack0.clips;

  // 新建字幕出厂＝小字(xsmall)：clipSubtitleStyle 得 {白/底/小字}、非默认、显式带 style 字段（用户 2026-07-18「添加的所有字幕默认是小字」·出厂即写实故存得住·导出逐句带上）
  assert.deepStrictEqual(clipSubtitleStyle(c0), { color: 'white', pos: 'bottom', size: 'xsmall' }, '新建字幕出厂＝白/底/小字(xsmall)');
  assert.ok(!isDefaultSubtitleStyle(clipSubtitleStyle(c0)), '出厂小字＝非默认（xsmall≠normal·必显式记住否则导出会退回常规＝所见非所得）');
  assert.deepStrictEqual(c0.style, { color: 'white', pos: 'bottom', size: 'xsmall' }, '新建字幕段显式带 style 字段（出厂小字·存档不丢）');
  const cues0 = exportSubtitleCues(p);
  assert.ok(cues0.every((c) => c.style && c.style.size === 'xsmall'), '新建字幕导出 cue 逐句带上小字(xsmall)外观（真烧进画面·所见即所得）');

  // 给第一句设「黄字/顶部/大字」——逐轴 patch，其余轴维持
  p = setClipSubtitleStyle(p, c0.id, { color: 'yellow' });
  p = setClipSubtitleStyle(p, c0.id, { pos: 'top', size: 'large' });
  const tt = requiredTextTrack(p);
  assert.deepStrictEqual(tt.clips[0].style, { color: 'yellow', pos: 'top', size: 'large' }, '逐轴 patch 后该段外观＝黄/顶/大（其余轴维持默认起点）');
  assert.deepStrictEqual(tt.clips[1].style, { color: 'white', pos: 'bottom', size: 'xsmall' }, '只改第一句·第二句仍是出厂小字·绝不被牵连（逐句独立）');

  // 导出：只有第一句带 style，第二句不带
  const cues1 = exportSubtitleCues(p);
  const firstCue = cues1.find((c) => c.text === '第一句');
  const secondCue = cues1.find((c) => c.text === '第二句');
  assert.ok(firstCue && secondCue, '两句字幕都应导出');
  assert.deepStrictEqual(firstCue.style, { color: 'yellow', pos: 'top', size: 'large' }, '导出 cue 必须逐句带上该句外观（真烧进画面）');
  assert.deepStrictEqual(secondCue.style, { color: 'white', pos: 'bottom', size: 'xsmall' }, '没手动改过的句子＝出厂小字·导出 cue 带上小字外观（新建默认小字·所见即所得）');

  // activeSubtitleCueAt：播放头落在第一句区间 → 返回 {text, style}（逐句外观口径·实时预览现由多位版 activeSubtitleCuesAt 承接·共用同一套逐句 style）
  const act = activeSubtitleCueAt(p, 2);
  assert.ok(act, '第 2 秒应命中第一句字幕');
  assert.equal(act.text, '第一句');
  assert.deepStrictEqual(act.style, { color: 'yellow', pos: 'top', size: 'large' }, '预览取词必须带该句外观（所见即所得）');
  const act2 = activeSubtitleCueAt(p, 5);
  assert.ok(act2, '第 5 秒应命中第二句字幕');
  assert.equal(act2.text, '第二句');
  assert.deepStrictEqual(act2.style, { color: 'white', pos: 'bottom', size: 'xsmall' }, '没手动改过的句子预览取词＝出厂小字外观（新建默认小字·不凭空出怪色）');

  // 改回默认（白/底/常规）→ 自动去掉 style 字段（旧工程 JSON 口径·往返无损）
  const p2 = setClipSubtitleStyle(p, c0.id, { color: 'white', pos: 'bottom', size: 'normal' });
  const tt2 = requiredTextTrack(p2);
  assert.ok(tt2.clips[0].style === undefined, '改回默认外观时·连 style 字段一起去掉（保持纯净·不留 {white,bottom,normal} 冗余）');

  // 一键套用到全部（用户 2026-07-18「选中某段字幕，拖动了位置和缩放大小后，点击套用到全部字幕，所有字幕都跟着移动同样的位置、缩放同样的大小」）：
  //   先把第一句在预览里拖到自由位置(0.3,0.42)、拖角缩放到 1.75 倍，再一键套全部——每一句都变得和第一句**一模一样**（同颜色/同位置档/同字号档 + 同自由位置 x/y + 同自由缩放 scale）。
  let pFree = setClipSubtitlePos(p, c0.id, 0.3, 0.42);   // 拖动位置
  pFree = setClipSubtitleScale(pFree, c0.id, 1.75);       // 拖角缩放
  const srcFull = clipSubtitleStyle(requiredTextTrack(pFree).clips[0]);
  assert.deepStrictEqual(srcFull, { color: 'yellow', pos: 'top', size: 'large', x: 0.3, y: 0.42, scale: 1.75 }, '第一句现＝黄/顶/大＋自由位置(0.3,0.42)＋自由缩放1.75（拖过位置与大小）');
  const p3 = applySubtitleStyleToAll(pFree, c0.id);
  const tt3 = requiredTextTrack(p3);
  assert.deepStrictEqual(tt3.clips[0].style, { color: 'yellow', pos: 'top', size: 'large', x: 0.3, y: 0.42, scale: 1.75 }, '源句自身外观原样保留');
  assert.deepStrictEqual(tt3.clips[1].style, { color: 'yellow', pos: 'top', size: 'large', x: 0.3, y: 0.42, scale: 1.75 }, '一键套用后·第二句也变成和第一句一模一样：黄/顶/大＋同一自由位置(0.3,0.42)＋同一缩放1.75（位置和大小一起套·用户 2026-07-18）');
  assert.notStrictEqual(tt3.clips[0].style, tt3.clips[1].style, '每段一份**独立副本**（绝不共享同一 style 引用·日后单独改某一句绝不牵连别句）');

  // 源句全默认(白/底/常规·没拖过位置/大小)时·一键套全部＝所有字幕一起回缺省·连 style 字段一起去掉（往返无损）
  const pAllDef = applySubtitleStyleToAll(p2, c0.id); // p2 里第一句已改回全默认（白/底/常规）
  const ttAllDef = requiredTextTrack(pAllDef);
  assert.ok(ttAllDef.clips.every((c) => c.style === undefined), '源句全默认时·一键套全部让每一句都去掉 style 字段（统一回缺省·不留冗余）');

  // 存档往返无损：逐句外观（连自由位置 x/y 与自由缩放 scale）必须原样解回来（doc sanitizeClips → normalizeSubtitleStyle 保住 Clip.style 全字段）
  const state: StudioEditorState = { project: p3, subColor: 'white', subPos: 'bottom', srcW: 1280, srcH: 720, srcUrl: '', srcDurSec: 10, hasAudio: false, materials: [] };
  const back = D.fromProjectContent(D.toProjectContent(state));
  const bt = requiredTextTrack(back.project);
  assert.deepStrictEqual(bt.clips[0].style, { color: 'yellow', pos: 'top', size: 'large', x: 0.3, y: 0.42, scale: 1.75 }, '工程存档往返后·逐句外观（含自由位置/缩放）一句不丢');
  assert.deepStrictEqual(bt.clips[1].style, { color: 'yellow', pos: 'top', size: 'large', x: 0.3, y: 0.42, scale: 1.75 });

  // 脏值安全：normalizeSubtitleStyle 认不得的轴退默认（绝不抛·绝不出怪色）
  assert.deepStrictEqual(normalizeSubtitleStyle({ color: '紫', pos: '斜', size: '巨' }), { color: 'white', pos: 'bottom', size: 'normal' });
  assert.deepStrictEqual(normalizeSubtitleStyle(null), { color: 'white', pos: 'bottom', size: 'normal' });
});

test('录屏创作·预览多位并存取词纯核 activeSubtitleCuesAt：顶部标题+底部字幕同一时刻各显各位（与导出 libass 同框）·同位置多句只显最优先·空档返回空数组·单句版口径不变', async () => {
  // 用户 2026-07-18：已有字幕时手动把标题做成顶部大字——导出成片本就「顶部标题 + 底部字幕」同框两行同时烧，
  //   预览也要同框才如实（旧版预览一次只显一句·顶部标题会被底部字幕暂时挤掉·只在字幕空档里露出来→预览不如实、易被误会「按钮没生效」）。
  //   命门：①顶部/底部可同一时刻各显一句（与 exportSubtitleCues 同口径）；②同一位置多句重叠只显**最优先**那句（顶层字幕轨优先·绝不叠成一团）；
  //         ③区间左闭右开；④空档/无字幕轨返回**空数组**（不是 null）；⑤旧的单句版 activeSubtitleCueAt 口径原样不变（不破坏既有调用）。
  //   改前必红：timeline 尚无 activeSubtitleCuesAt 时本条即红。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { createProject, addSubtitleTrack, addTitleCardClip, activeSubtitleCuesAt, activeSubtitleCueAt } = T as any;

  // 底部一条字幕轨(一句 [0,5))，再把标题做成顶部大字（复用同一条字幕轨·就近落上去·铺满 [0,10)）——正是「已有字幕→手动加标题」的真实结构
  let p = createProject(1280, 720);
  p = addSubtitleTrack(p, [{ start: 0, end: 5, text: '底部字幕' }]).project;
  p = addTitleCardClip(p, '顶部大标题', 10).project;

  // t=2：顶部标题 + 底部字幕同时在场 → 返回两句、各在各位置（这就是导出成片里同框的样子）
  const cues = activeSubtitleCuesAt(p, 2);
  assert.strictEqual(cues.length, 2, '顶部标题+底部字幕同一时刻应各显一句（共两句·与导出同框）');
  const top = cues.find((c: any) => c.style.pos === 'top');
  const bottom = cues.find((c: any) => c.style.pos === 'bottom');
  assert.ok(top && top.text === '顶部大标题', '顶部槽＝顶部大标题');
  assert.strictEqual(top.style.size, 'large', '顶部标题＝大字（addTitleCardClip 套的 top+large）');
  assert.ok(bottom && bottom.text === '底部字幕', '底部槽＝底部字幕');

  // t=7：底部字幕已过([0,5)) → 只剩顶部标题一句
  const cues7 = activeSubtitleCuesAt(p, 7);
  assert.strictEqual(cues7.length, 1, '底部字幕过后仅顶部标题在场→只一句');
  assert.strictEqual(cues7[0].style.pos, 'top');

  // 空档：无任何字幕 → 空数组（不是 null）；单句版仍返回 null（口径不变·未破坏既有调用）
  assert.deepStrictEqual(activeSubtitleCuesAt(p, 15), [], '空档返回空数组（不是 null）');
  assert.strictEqual(activeSubtitleCueAt(p, 15), null, '单句版空档仍返回 null（既有口径原样不变）');

  // 同一位置多句重叠：再加一条更晚的底部字幕轨(也覆盖 t=2) → 底部只显最优先那句（顶层字幕轨·绝不叠团）
  const p2 = addSubtitleTrack(p, [{ start: 0, end: 5, text: '第二条底部' }]).project;
  const cues2 = activeSubtitleCuesAt(p2, 2);
  const bottoms = cues2.filter((c: any) => c.style.pos === 'bottom');
  assert.strictEqual(bottoms.length, 1, '同一位置(底部)多句重叠·只显最优先那一句（绝不叠成一团）');
  assert.strictEqual(bottoms[0].text, '底部字幕', '底部保留最优先(顶层字幕轨·先出现)那句');
});

test('录屏创作·逐句字幕外观全链接线：前端每句 cue 带 style→api 序列化→routes 白名单校验→引擎 normalize_export_cues 挂 look→studio 逐句内联标签烧进 SRT；StudioEditor 面板逐句选色/位/字号＋一键套全部＋预览逐句渲染', () => {
  // 红线：逐句外观若只在剪辑器点亮、导出成片仍整条统一＝半截假功能（用户逐句调了色，导出却没生效），违背诚实，不许。
  //   外观要一路：前端 cue.style →（api 查询串带整条 cue 含 style）→ routes 逐轴白名单校验后转发 → 引擎按非默认挂 look → studio 编成 libass 内联标签烧进 SRT。
  //   改前必红：api 的 cues 类型带 style、routes 逐轴白名单、引擎 look、StudioEditor 逐句面板 任一没做，本条即红。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // api：导出选项的 cues 每条都能带 style（颜色/位置/字号 + 自由位置 x/y + 自由缩放 scale），随查询串一并发后端（不是只发 start/end/text）
  assert.ok(/cues\?:\s*Array<\{[^}]*style\?:\s*\{[^}]*color[^}]*pos[^}]*size[^}]*x\?:\s*number[^}]*y\?:\s*number[^}]*scale\?:\s*number[^}]*\}/.test(api), 'StudioTimelineExportOptions.cues 每条必须能带逐句外观 style（color/pos/size 三档 + 拖动位置 x/y + 拖角缩放 scale·真发后端·所见即所得·用户 2026-07-18）');

  const routes = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  // routes：逐句 style 三轴都必须过白名单校验（脏值不透传·防注入怪标签），三轴齐全才起一条 style、挂上 cue.style 转发引擎
  assert.ok(/const\s+style\s*:\s*ExportCueStyle\s*=\s*\{\s*color\s*,\s*pos\s*,\s*size\s*\}/.test(routes), 'routes 三轴齐全才起一条 style（ExportCueStyle·color/pos/size 底子）');
  assert.ok(/cue\.style\s*=\s*style/.test(routes), 'routes 必须把校验通过的逐句外观挂回 cue.style 转发引擎');
  assert.ok(/(white[\s\S]{0,30}yellow[\s\S]{0,30}black|\['white',\s*'yellow',\s*'black'\])/.test(routes), 'routes 逐句颜色必须走白名单（白/黄/黑·脏色不透传）');
  assert.ok(/(small[\s\S]{0,30}normal[\s\S]{0,30}large|\['small',\s*'normal',\s*'large'\])/.test(routes), 'routes 逐句字号必须走白名单（小/常规/大·脏值不透传）');
  // 自由位置/缩放（用户 2026-07-18「字幕可在预览里拖动位置、拖四角缩放大小」）：x/y 成对且有限才转发、scale 有限正数才转发；此处**不夹取**，交引擎 normalize_subtitle_look 单一收口（同一逻辑只留一处）。
  assert.ok(/Number\.isFinite\(x\)\s*&&\s*Number\.isFinite\(y\)\s*\)\s*\{\s*style\.x\s*=\s*x;\s*style\.y\s*=\s*y;/.test(routes), 'routes 自由位置 x/y 必须成对且有限才转发（缺一个＝当没拖过位置·防脏值透进引擎）');
  assert.ok(/Number\.isFinite\(scale\)\s*&&\s*scale\s*>\s*0\s*\)\s*\{\s*style\.scale\s*=\s*scale;/.test(routes), 'routes 自由缩放 scale 必须有限正数才转发（拖四角改大小·脏/零/负不透传）');

  const cut = readScreencutSrc();
  // 引擎：normalize_export_cues 只对**非默认**逐句 style 挂 look（默认＝不挂·该句文本一字不动·零回归）·并经 studio.normalize_subtitle_look 归一
  assert.ok(/normalize_export_cues[\s\S]{0,1800}not\s+studio\.is_default_look\s*\([\s\S]{0,200}look["']\]\s*=\s*studio\.normalize_subtitle_look/.test(cut), 'normalize_export_cues 必须只对非默认外观挂 look（默认不挂·零回归）·并经 studio.normalize_subtitle_look 归一');

  const stu = readStudioCoreSrc();
  // studio：逐句外观编成 libass 内联覆盖标签，cues_to_srt 把它贴在该句正文最前
  assert.ok(/def\s+subtitle_look_tags\s*\(/.test(stu), 'studio 必须有 subtitle_look_tags（把逐句外观编成 libass 内联覆盖标签）');
  assert.ok(/def\s+normalize_subtitle_look\s*\(/.test(stu), 'studio 必须有 normalize_subtitle_look（单一可信来源·脏值安全退默认）');
  assert.ok(/def\s+is_default_look\s*\(/.test(stu), 'studio 必须有 is_default_look（全默认＝不带标签·零回归）');
  assert.ok(/SUBTITLE_SIZE_PCT\s*=\s*\{[^}]*xsmall[^}]*60[^}]*small[^}]*80[^}]*normal[^}]*100[^}]*large[^}]*140/.test(stu), 'studio 字号百分比必须四档 xsmall60/small80/normal100/large140（与前端 SUBTITLE_SIZE_SCALE 同一套·用户 2026-07-18 新增最小档「小字」）');
  assert.ok(/SUBTITLE_INLINE_ALIGN\s*=\s*\{[^}]*bottom[^}]*2[^}]*top[^}]*8/.test(stu), '逐句内联 \\an 必须走小键盘编号（底2/顶8）——与 force_style 的旧版 SSA 编号（顶6）体系不同·绝不混用');
  assert.ok(/cues_to_srt[\s\S]{0,400}subtitle_look_tags[\s\S]{0,200}(tags\s*\+\s*body|body\s*=\s*tags)/.test(stu), 'cues_to_srt 必须把逐句内联标签贴在该句正文最前（libass 逐句生效·覆盖 force_style 整片默认）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // StudioEditor：逐句面板（选色/位/字号）＋一键套全部＋预览按逐句外观渲染
  assert.ok(/import\s+\{[^}]*setClipSubtitleStyle[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 setClipSubtitleStyle（逐句改外观）');
  assert.ok(/import\s+\{[^}]*applySubtitleStyleToAll[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 applySubtitleStyleToAll（一键套全部）');
  assert.ok(/import\s+\{[^}]*activeSubtitleCuesAt[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 activeSubtitleCuesAt（预览逐句取词带外观·顶部/底部可同框）');
  assert.ok(/setSubStyle\s*\(\s*\{[^}]*size[^}]*\}/.test(ed) || /setSubStyle\([\s\S]{0,60}size/.test(ed), '剪辑器面板必须有字号选择（小/常规/大·逐句调·不只颜色位置）');
  assert.ok(/applySubStyleAll\s*\(/.test(ed), '剪辑器必须有「套用到全部字幕」按钮（applySubStyleAll·省逐句点）');
  assert.ok(/activeSubCues/.test(ed), '预览必须按 activeSubCues（逐句外观·顶部/底部可同框）渲染字幕·不是整条统一');
  // 预览字号：不再用死的 se-sub-s-* 类，改由**有效字号** subtitleEffectivePct 内联算 font-size（自由缩放 scale 与字号档同一口径·单一可信来源·与导出切分/烧录同比例·所见即所得）
  assert.ok(/import\s+\{[^}]*subtitleEffectivePct[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 subtitleEffectivePct（预览逐句字号单一来源·自由缩放/字号档统一换算）');
  assert.ok(/subtitleEffectivePct\([^)]*\)\s*\/\s*100/.test(ed), '预览逐句字号必须用 subtitleEffectivePct(...)/100 内联算（不再用死的 se-sub-s-* 类·拖四角放大后一行同比例更大）');
  assert.ok(/fontSize[\s\S]{0,40}--se-sub-unit/.test(ed), '预览字号内联到 fontSize（基于 --se-sub-unit 乘有效百分比·所见即所得随缩放）');
});

test('录屏创作·字幕自由位置/缩放(主流剪辑式非破坏)纯核 setClipSubtitlePos/setClipSubtitleScale/resetClipSubtitleTransform/subtitleEffectivePct：拖动改位置、拖四角改大小、一键还原·预览与导出同口径（用户 2026-07-18「字幕可在预览里拖动位置、拖四角缩放大小」）', async () => {
  // 红线：字幕能在预览里拖位置、拖四角缩放，但导出成片没跟着变＝半截假功能（用户拖到左上角、导出却还在底部居中），违背所见即所得，不许。
  //   位置/缩放要一路：拖动→纯核 setClipSubtitlePos/Scale 写 style.x/y/scale（收口夹取·单一可信来源）→ exportSubtitleCues 随拆分段一并带过 →（api→routes 转发→）引擎走原生 ASS \pos/\fscx 逐像素同位。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { createProject, addTrack, addClip, addSubtitleTrack, setClipSubtitlePos, setClipSubtitleScale, resetClipSubtitleTransform, subtitleEffectivePct, isDefaultSubtitleStyle, clipSubtitleStyle, activeSubtitleCuesAt, exportSubtitleCues } = T as any;

  const subClips = (pp: any) => pp.tracks.find((t: any) => t.kind === 'text').clips;
  const styleOf = (pp: any, id: string) => clipSubtitleStyle(subClips(pp).find((c: any) => c.id === id));

  // 一条视频轨（导出重映射要有视频段）+ 一条底部常规白字幕（全默认·复位后能连 style 字段一起清）
  let p = createProject(1280, 720);
  const vt = addTrack(p, 'video'); p = vt.project;
  p = addClip(p, vt.trackId, { id: 'v0', materialId: 'm', start: 0, duration: 10, inPoint: 0 });
  p = addSubtitleTrack(p, [{ start: 1, end: 4, text: '你好世界', style: { color: 'white', pos: 'bottom', size: 'normal' } }]).project;
  const subId = subClips(p)[0].id;

  // —— setClipSubtitlePos：档位字幕转自由定位·写归一中心·夹 0..1·非有限不写·找不到原样返回 ——
  let s = styleOf(setClipSubtitlePos(p, subId, 0.42, 0.18), subId);
  assert.ok(Math.abs(s.x - 0.42) < 1e-9 && Math.abs(s.y - 0.18) < 1e-9, '拖动写入归一中心 x/y');
  assert.ok(!isDefaultSubtitleStyle(s), '有了自由位置就不再是默认外观（导出必带·走原生 ASS \\pos 精确摆放）');
  assert.ok(s.color === 'white' && s.pos === 'bottom' && s.size === 'normal', '其余外观轴（色/位/字号档）拖位置时沿用不动');
  s = styleOf(setClipSubtitlePos(p, subId, 1.5, -0.3), subId);
  assert.ok(s.x === 1 && s.y === 0, '越界坐标夹回画面内 0..1（1.5→1·-0.3→0·单一收口 normalizeSubtitleStyle）');
  assert.strictEqual(setClipSubtitlePos(p, subId, NaN, 0.5), p, '非有限坐标一律不写（原样返回·绝不落脏值）');
  assert.strictEqual(setClipSubtitlePos(p, 'nope', 0.5, 0.5), p, '找不到该段原样返回');

  // —— setClipSubtitleScale：写自由缩放·夹 0.1..10·非正不写·覆盖字号档 ——
  s = styleOf(setClipSubtitleScale(p, subId, 2), subId);
  assert.ok(Math.abs(s.scale - 2) < 1e-9, '拖四角写入 scale');
  assert.strictEqual(subtitleEffectivePct(s), 200, 'scale=2 → 有效字号 200%（覆盖字号档·预览与导出同口径）');
  assert.strictEqual(styleOf(setClipSubtitleScale(p, subId, 99), subId).scale, 10, '过大夹到 10');
  assert.strictEqual(styleOf(setClipSubtitleScale(p, subId, 0.001), subId).scale, 0.1, '过小夹到 0.1');
  assert.strictEqual(setClipSubtitleScale(p, subId, 0), p, 'scale=0 非法→原样返回（绝不缩没）');
  assert.strictEqual(setClipSubtitleScale(p, subId, -1), p, '负倍率非法→原样返回');

  // —— subtitleEffectivePct 没缩放走字号档（与引擎 SUBTITLE_SIZE_PCT / 旧 .se-sub-s-* 同比例·单一可信来源） ——
  assert.strictEqual(subtitleEffectivePct({ color: 'white', pos: 'bottom', size: 'xsmall' }), 60, '小字 60%');
  assert.strictEqual(subtitleEffectivePct({ color: 'white', pos: 'bottom', size: 'normal' }), 100, '常规 100%');
  assert.strictEqual(subtitleEffectivePct({ color: 'white', pos: 'bottom', size: 'large' }), 140, '巨大 140%');

  // —— resetClipSubtitleTransform：去掉 x/y/scale 回档位；回到全默认则连 style 字段一起清（旧工程 JSON 往返无损·零回归） ——
  let moved = setClipSubtitleScale(setClipSubtitlePos(p, subId, 0.3, 0.3), subId, 3);
  assert.strictEqual(subClips(resetClipSubtitleTransform(moved, subId)).find((c: any) => c.id === subId).style, undefined, '复位后回到全默认（白/底/常规）→ 连 style 字段一起清（与旧工程 JSON 一致·不落空壳）');

  // —— 自由字幕与档位字幕可同框并存（各占各的槽·绝不同位叠团） ——
  let mix = setClipSubtitlePos(p, subId, 0.5, 0.2); // 这句变自由
  const mixTid = mix.tracks.find((t: any) => t.kind === 'text').id;
  mix = addClip(mix, mixTid, { id: 'sub-slot', materialId: '', start: 1, duration: 3, inPoint: 0, text: '底部这句', style: { color: 'white', pos: 'bottom', size: 'normal' } });
  assert.strictEqual(activeSubtitleCuesAt(mix, 2).length, 2, '同一时刻：自由摆放一句 + 底部档位一句 → 两句都显（各摆各的·不叠团）');

  // —— 导出：自由位置/缩放随拆分后的每一小段一并带过（rule 5e·导出所见即所得） ——
  let ex = setClipSubtitleScale(setClipSubtitlePos(p, subId, 0.4, 0.15), subId, 1.6);
  const frag = exportSubtitleCues(ex).find((c: any) => c.text === '你好世界');
  assert.ok(frag && frag.style && Math.abs(frag.style.x - 0.4) < 1e-9 && Math.abs(frag.style.y - 0.15) < 1e-9 && Math.abs(frag.style.scale - 1.6) < 1e-9, '导出 cue 必须带上自由位置 x/y 与缩放 scale（引擎据此走原生 ASS \\pos/\\fscx·与预览逐像素同位）');
});

test('录屏创作·字幕拖位置/拖四角缩放 UI 接线（StudioEditor 预览层）：本体可拖移位、选中现四角把手可缩放、面板有「恢复默认位置大小」——主流剪辑式所见即所得', () => {
  // 红线：纯核能拖能缩，但预览层没接上＝用户根本拖不动，功能等于没做。本条把「预览字幕本体绑拖移、选中冒出四角把手绑缩放、面板给复位钮」逐条钉死。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 引入纯核动作（写位置/写缩放/复位·单一可信来源在 timeline.ts·预览层只算几何不自判夹取）
  assert.ok(/import\s+\{[^}]*setClipSubtitlePos[^}]*\}\s+from\s+['"]\.(\.\/utils)?\/timeline['"]/.test(ed), '写归一中心必须走 timeline 的 setClipSubtitlePos（2026-08-24 字幕拖拽几何拆 dragmath·import 可在剪辑器或 dragmath）');
  assert.ok(/import\s+\{[^}]*setClipSubtitleScale[^}]*\}\s+from\s+['"]\.(\.\/utils)?\/timeline['"]/.test(ed), '写缩放必须走 timeline 的 setClipSubtitleScale（同上·合并读）');
  assert.ok(/import\s+\{[^}]*resetClipSubtitleTransform[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 resetClipSubtitleTransform（一键复位）');
  // 模板：字幕本体绑「移动」拖拽；选中后冒出四角把手，四角各绑一种缩放方向
  assert.ok(/beginSubDrag\(\s*\$event\s*,\s*cue\.clipId\s*,\s*'move'\s*\)/.test(ed), '预览字幕本体必须绑 beginSubDrag(...,\'move\')（拖本体＝移位）');
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    assert.ok(new RegExp(`se-oh-${corner}[\\s\\S]{0,80}beginSubDrag\\(\\s*\\$event\\s*,\\s*cue\\.clipId\\s*,\\s*'${corner}'\\s*\\)`).test(ed), `选中字幕必须有 ${corner} 角把手并绑 beginSubDrag(...,'${corner}')（拖四角＝以中心为轴缩放）`);
  }
  assert.ok(/cue\.clipId\s*===\s*selectedClipId/.test(ed), '四角把手只在该句选中时出现（cue.clipId === selectedClipId·没选中不碍事）');
  // 拖拽三段式：按下建状态、移动实时预览、松手落定（可撤销）——与画中画/主视频框选拖拽同一套严谨度
  assert.ok(/function\s+beginSubDrag\s*\(/.test(ed), '必须有 beginSubDrag（按下量出中心、建拖拽状态）');
  assert.ok(/function\s+onSubDragMove\s*\(/.test(ed), '必须有 onSubDragMove（拖动中实时预览·不进历史）');
  assert.ok(/function\s+onSubDragEnd\s*\(/.test(ed), '必须有 onSubDragEnd（松手落定·没动则不留步·可撤销）');
  assert.ok(/function\s+subDragResult\s*\(/.test(ed), '必须有 subDragResult（把指针位移换算成新的位置/缩放·移动与四角共用一处几何）');
  // 样式：字幕本体接住指针（否则拖不动）——从原先的 pointer-events:none 改成 auto
  assert.ok(/\.se-subtitle\s*\{[^}]*pointer-events:\s*auto/.test(ed), '.se-subtitle 必须 pointer-events:auto（接住指针才拖得动·原先 none 是拖不动的）');
  // 面板：拖过位置/大小的这句才现「恢复默认位置大小」钮（selSubIsFree 控显·点了走 resetSubTransform）
  assert.ok(/selSubIsFree/.test(ed), '面板必须有 selSubIsFree（判这句是否被拖过位置/大小·据它显复位钮）');
  assert.ok(/@click="resetSubTransform"[\s\S]{0,80}恢复默认位置大小/.test(ed), '面板必须有「恢复默认位置大小」按钮并绑 resetSubTransform（一键还原·可撤销）');
});

test('录屏创作·变速(主流剪辑式非破坏)纯核 clipSpeedRate/clipOutputDuration + 变速下的字幕重映射：成片时长按倍率压缩·字幕自动跟着对齐（快进不错位）', async () => {
  // 变速会改变片段在成片里的**输出时长**：2× 快进 6 秒素材只占 3 秒、0.5× 慢放占 12 秒。
  //   若字幕重映射仍按时间线原始时长推进/取片内偏移，一旦有段变速，其后所有字幕整体错位。这是变速能对上字幕的命门，必须纯核钉死。
  //   前端算的输出时长(src/rate)必须与引擎逐段烧的 (e−s)/rate 分毫一致（同一套夹取规则·同一 [SPEED_MIN,SPEED_MAX]）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { createProject, addTrack, addClip, addSubtitleTrack, exportSubtitleCues, setClipEffect, clipSpeedRate, clipOutputDuration, SPEED_MIN, SPEED_MAX } = T as any;

  // —— clipSpeedRate：读倍率·非法/缺失/恰为1→1·夹到 [SPEED_MIN,SPEED_MAX]·非变速效果不认 ——
  const mk = (effects?: any) => ({ id: 'c', materialId: 'm', start: 0, duration: 6, inPoint: 0, effects });
  assert.strictEqual(clipSpeedRate(mk()), 1, '没挂变速→原速 1');
  assert.strictEqual(clipSpeedRate(mk([{ type: 'speed', params: { rate: 2 } }])), 2, '读出倍率 2');
  assert.strictEqual(clipSpeedRate(mk([{ type: 'speed', params: { rate: 100 } }])), SPEED_MAX, '超上限→夹到 SPEED_MAX');
  assert.strictEqual(clipSpeedRate(mk([{ type: 'speed', params: { rate: 0.01 } }])), SPEED_MIN, '超下限→夹到 SPEED_MIN');
  assert.strictEqual(clipSpeedRate(mk([{ type: 'speed', params: { rate: 0 } }])), 1, 'rate=0 非法→退回原速 1（绝不除以 0）');
  assert.strictEqual(clipSpeedRate(mk([{ type: 'speed', params: { rate: -3 } }])), 1, '负倍率非法→退回原速 1');
  assert.strictEqual(clipSpeedRate(mk([{ type: 'speed' }])), 1, '变速层缺 params→原速 1');
  assert.strictEqual(clipSpeedRate(mk([{ type: 'mute' }, { type: 'sharpen' }])), 1, '只挂了别的效果→原速 1（非变速效果不认）');

  // —— clipOutputDuration：src/rate；坏时长→0 ——
  assert.strictEqual(clipOutputDuration(mk([{ type: 'speed', params: { rate: 2 } }])), 3, '6 秒 ÷2 = 成片 3 秒');
  assert.strictEqual(clipOutputDuration(mk([{ type: 'speed', params: { rate: 0.5 } }])), 12, '6 秒 ÷0.5 = 成片 12 秒');
  assert.strictEqual(clipOutputDuration(mk()), 6, '没变速→成片时长＝时间线时长 6 秒');
  assert.strictEqual(clipOutputDuration({ ...mk(), duration: 0 }), 0, '零时长→0（不会进导出）');
  assert.strictEqual(clipOutputDuration({ ...mk(), duration: -5 }), 0, '负时长→0（不产负片）');

  // —— exportSubtitleCues 在变速下：clip-0 时间线[0,6] 挂 2× → 成片占 3 秒；clip-1 时间线[6,10] 原速 → 接在成片 3 秒后占 4 秒 ——
  let p = createProject(1280, 720);
  const vt = addTrack(p, 'video'); p = vt.project;
  p = addClip(p, vt.trackId, { id: 'v0', materialId: 'm', start: 0, duration: 6, inPoint: 0 });
  p = addClip(p, vt.trackId, { id: 'v1', materialId: 'm', start: 6, duration: 4, inPoint: 0 });
  p = setClipEffect(p, 'v0', 'speed', { rate: 2 });
  // A 铺满 clip-0(时间线[0,6]·2×)→成片 [0,3]；B 铺满 clip-1(时间线[6,10]·原速)→成片 [3,7]；C 在 clip-0 内时间线[2,4]→成片 [1,2]
  p = addSubtitleTrack(p, [
    { start: 0, end: 6, text: 'A' },
    { start: 6, end: 10, text: 'B' },
    { start: 2, end: 4, text: 'C' },
  ]).project;
  const out = exportSubtitleCues(p).map((c: any) => [Number(c.start.toFixed(4)), Number(c.end.toFixed(4)), c.text]);
  const has = (s: number, e: number, t: string) => out.some((r: any[]) => Math.abs(r[0] - s) < 1e-6 && Math.abs(r[1] - e) < 1e-6 && r[2] === t);
  assert.ok(has(0, 3, 'A'), 'A 铺满 2× 的 clip-0(6秒素材)→成片压到 [0,3]');
  assert.ok(has(3, 7, 'B'), 'B 铺满原速 clip-1→接在 clip-0 的成片输出时长 3 秒之后，落 [3,7]（推进量用的是输出时长而非时间线时长）');
  assert.ok(has(1, 2, 'C'), 'C 在 2× clip-0 内时间线[2,4]→片内偏移也按倍率压缩，落成片 [1,2]（快进后字幕也提前）');

  // 对照：把变速摘掉，B 应回到 [6,10]——证明错位确由「未按输出时长」引起、变速这一处修对了
  const p2 = T.removeClipEffect(p, 'v0', 'speed');
  const out2 = exportSubtitleCues(p2).map((c: any) => [Number(c.start.toFixed(4)), Number(c.end.toFixed(4)), c.text]);
  assert.ok(out2.some((r: any[]) => Math.abs(r[0] - 6) < 1e-6 && Math.abs(r[1] - 10) < 1e-6 && r[2] === 'B'), '摘掉变速后 B 回到 [6,10]（原速下推进量＝时间线时长·与旧行为一致·零回归）');
});

test('录屏创作·定格结尾(主流剪辑式非破坏)纯核 clipFreezeHold/clipOutputDuration + 定格下的字幕对轴：片尾多停 N 秒延长该段·其后字幕整体顺延（定格尾不背字幕）', async () => {
  // 定格结尾在某段片尾把最后一帧多停 hold 秒，改变该段在成片里的**输出时长**（6 秒素材挂 2 秒定格→占 8 秒）。
  //   其后所有片段的字幕必须整体顺延；定格尾是静止末帧、不承载任何字幕（片内字幕按原速映射·不受定格影响）。
  //   前端算的输出时长(src/rate + hold)必须与引擎逐段烧的 (e−s)/rate + tpad hold 分毫一致（同一套夹取规则·同一默认 2 秒/上限 60 秒）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { createProject, addTrack, addClip, addSubtitleTrack, exportSubtitleCues, setClipEffect, clipFreezeHold, clipOutputDuration, FREEZE_DEFAULT_HOLD, FREEZE_MAX_HOLD } = T as any;

  // —— clipFreezeHold：没挂→0·读 hold·超上限夹 FREEZE_MAX_HOLD·缺 params/非法/<=0→默认 2·非定格效果不认 ——
  const mk = (effects?: any) => ({ id: 'c', materialId: 'm', start: 0, duration: 6, inPoint: 0, effects });
  assert.strictEqual(clipFreezeHold(mk()), 0, '没挂定格→0（不延长）');
  assert.strictEqual(clipFreezeHold(mk([{ type: 'freeze', params: { hold: 3.5 } }])), 3.5, '读出定格秒数 3.5');
  assert.strictEqual(clipFreezeHold(mk([{ type: 'freeze', params: { hold: 999 } }])), FREEZE_MAX_HOLD, '超上限→夹到 FREEZE_MAX_HOLD（60 秒）');
  assert.strictEqual(clipFreezeHold(mk([{ type: 'freeze' }])), FREEZE_DEFAULT_HOLD, '定格层缺 params→默认 2 秒（绝不当没挂）');
  assert.strictEqual(clipFreezeHold(mk([{ type: 'freeze', params: { hold: 0 } }])), FREEZE_DEFAULT_HOLD, 'hold=0 非法→回落默认 2 秒（0 秒等于没定格·不留假档）');
  assert.strictEqual(clipFreezeHold(mk([{ type: 'freeze', params: { hold: -3 } }])), FREEZE_DEFAULT_HOLD, '负定格非法→回落默认 2 秒');
  assert.strictEqual(clipFreezeHold(mk([{ type: 'mute' }, { type: 'sharpen' }])), 0, '只挂了别的效果→0（非定格效果不认）');

  // —— clipOutputDuration：src/rate + hold；坏时长→0（不凭空加定格尾） ——
  assert.strictEqual(clipOutputDuration(mk([{ type: 'freeze', params: { hold: 2 } }])), 8, '6 秒 + 定格 2 秒 = 成片 8 秒');
  assert.strictEqual(clipOutputDuration(mk([{ type: 'freeze' }])), 8, '6 秒 + 默认定格 2 秒 = 成片 8 秒');
  assert.strictEqual(clipOutputDuration(mk([{ type: 'speed', params: { rate: 2 } }, { type: 'freeze', params: { hold: 2 } }])), 5, '2× 快进(6÷2=3 秒)后再挂 2 秒定格 = 成片 5 秒（先变速·后定格）');
  assert.strictEqual(clipOutputDuration(mk()), 6, '没定格→成片时长＝时间线时长 6 秒');
  assert.strictEqual(clipOutputDuration({ ...mk([{ type: 'freeze', params: { hold: 2 } }]), duration: 0 }), 0, '零时长→0（不会进导出·也不给它凭空加定格尾）');

  // —— exportSubtitleCues 在定格下：clip-0 时间线[0,6] 挂 2 秒定格 → 成片占 8 秒；clip-1 时间线[6,10] → 接在成片 8 秒后占 4 秒 ——
  let p = createProject(1280, 720);
  const vt = addTrack(p, 'video'); p = vt.project;
  p = addClip(p, vt.trackId, { id: 'v0', materialId: 'm', start: 0, duration: 6, inPoint: 0 });
  p = addClip(p, vt.trackId, { id: 'v1', materialId: 'm', start: 6, duration: 4, inPoint: 0 });
  p = setClipEffect(p, 'v0', 'freeze', { hold: 2 });
  // A 铺满 clip-0 内容[0,6]→成片 [0,6]（定格尾[6,8]不背字幕）；B 铺满 clip-1(时间线[6,10])→成片 [8,12]（顺延 clip-0 的 8 秒输出）；C 在 clip-0 内[2,4]→成片 [2,4]（片内按原速映射·定格不改片内偏移）
  p = addSubtitleTrack(p, [
    { start: 0, end: 6, text: 'A' },
    { start: 6, end: 10, text: 'B' },
    { start: 2, end: 4, text: 'C' },
  ]).project;
  const out = exportSubtitleCues(p).map((c: any) => [Number(c.start.toFixed(4)), Number(c.end.toFixed(4)), c.text]);
  const has = (s: number, e: number, t: string) => out.some((r: any[]) => Math.abs(r[0] - s) < 1e-6 && Math.abs(r[1] - e) < 1e-6 && r[2] === t);
  assert.ok(has(0, 6, 'A'), 'A 铺满 clip-0 内容→成片 [0,6]（定格尾在其后·不侵占字幕）');
  assert.ok(has(8, 12, 'B'), 'B 铺满 clip-1→接在 clip-0 的输出时长 8 秒(含 2 秒定格尾)之后，落 [8,12]（推进量含定格·其后字幕整体顺延）');
  assert.ok(has(2, 4, 'C'), 'C 在 clip-0 内[2,4]→片内偏移按原速映射，落成片 [2,4]（定格只在片尾延长·不改片内字幕位置）');

  // 对照：把定格摘掉，B 应回到 [6,10]——证明顺延确由「定格延长了输出时长」引起、定格这一处修对了
  const p2 = T.removeClipEffect(p, 'v0', 'freeze');
  const out2 = exportSubtitleCues(p2).map((c: any) => [Number(c.start.toFixed(4)), Number(c.end.toFixed(4)), c.text]);
  assert.ok(out2.some((r: any[]) => Math.abs(r[0] - 6) < 1e-6 && Math.abs(r[1] - 10) < 1e-6 && r[2] === 'B'), '摘掉定格后 B 回到 [6,10]（无定格尾·推进量＝时间线时长·与旧行为一致·零回归）');
});

test('录屏创作·来回循环(主流剪辑式非破坏)纯核 clipHasBoomerang/clipOutputDuration + 来回循环下的字幕对轴：正放接倒放使该段时长翻倍·字幕只落正放的前半段·其后字幕整体顺延（倒放半段不背字幕）', async () => {
  // 来回循环把某段正放一遍再倒放一遍，该段在成片里的**输出时长翻倍**（6 秒素材→占 12 秒），且这段一律静音（倒放声是鬼畜音）。
  //   字幕只落在正放的前半段 [0, 源长/rate)（片内映射 (s−vStart)/rate 天然只覆盖前半段）·倒放的后半段不承载任何字幕；其后所有片段的字幕必须整体顺延。
  //   前端算的输出时长 2×(src/rate)+hold 必须与引擎逐段烧的 split→reverse→concat（＋tpad hold）分毫一致（合成顺序 变速→来回循环→定格）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { createProject, addTrack, addClip, addSubtitleTrack, exportSubtitleCues, setClipEffect, clipHasBoomerang, clipOutputDuration } = T as any;

  // —— clipHasBoomerang：没挂→false·挂了→true·非来回循环效果不认 ——
  const mk = (effects?: any) => ({ id: 'c', materialId: 'm', start: 0, duration: 6, inPoint: 0, effects });
  assert.strictEqual(clipHasBoomerang(mk()), false, '没挂来回循环→false');
  assert.strictEqual(clipHasBoomerang(mk([{ type: 'boomerang' }])), true, '挂了来回循环→true');
  assert.strictEqual(clipHasBoomerang(mk([{ type: 'mute' }, { type: 'sharpen' }])), false, '只挂了别的效果→false（非来回循环效果不认）');

  // —— clipOutputDuration：来回循环使该段翻倍（在变速之后·定格之前）；坏时长→0 ——
  assert.strictEqual(clipOutputDuration(mk([{ type: 'boomerang' }])), 12, '6 秒素材来回循环 = 正放+倒放 = 成片 12 秒（翻倍）');
  assert.strictEqual(clipOutputDuration(mk([{ type: 'speed', params: { rate: 2 } }, { type: 'boomerang' }])), 6, '2× 快进(6÷2=3 秒)再来回循环(×2) = 成片 6 秒（先变速·后来回循环）');
  assert.strictEqual(clipOutputDuration(mk([{ type: 'boomerang' }, { type: 'freeze', params: { hold: 2 } }])), 14, '来回循环(6×2=12 秒)再挂 2 秒定格 = 成片 14 秒（来回循环→定格）');
  assert.strictEqual(clipOutputDuration(mk([{ type: 'speed', params: { rate: 2 } }, { type: 'boomerang' }, { type: 'freeze', params: { hold: 2 } }])), 8, '2× 快进(3 秒)→来回循环(×2=6 秒)→定格(+2 秒) = 成片 8 秒（变速→来回循环→定格三者叠加）');
  assert.strictEqual(clipOutputDuration(mk()), 6, '没来回循环→成片时长＝时间线时长 6 秒');
  assert.strictEqual(clipOutputDuration({ ...mk([{ type: 'boomerang' }]), duration: 0 }), 0, '零时长→0（不会进导出·也不给它凭空翻倍）');

  // —— exportSubtitleCues 在来回循环下：clip-0 时间线[0,6] 挂来回循环 → 成片占 12 秒（正放[0,6]+倒放[6,12]）；clip-1 时间线[6,10] → 接在成片 12 秒后占 4 秒 ——
  let p = createProject(1280, 720);
  const vt = addTrack(p, 'video'); p = vt.project;
  p = addClip(p, vt.trackId, { id: 'v0', materialId: 'm', start: 0, duration: 6, inPoint: 0 });
  p = addClip(p, vt.trackId, { id: 'v1', materialId: 'm', start: 6, duration: 4, inPoint: 0 });
  p = setClipEffect(p, 'v0', 'boomerang');
  // A 铺满 clip-0 内容[0,6]→成片正放前半段 [0,6]（倒放后半段[6,12]不背字幕）；B 铺满 clip-1(时间线[6,10])→成片 [12,16]（顺延 clip-0 的 12 秒输出）；C 在 clip-0 内[2,4]→成片 [2,4]（片内按原速映射·只落前半段）
  p = addSubtitleTrack(p, [
    { start: 0, end: 6, text: 'A' },
    { start: 6, end: 10, text: 'B' },
    { start: 2, end: 4, text: 'C' },
  ]).project;
  const out = exportSubtitleCues(p).map((c: any) => [Number(c.start.toFixed(4)), Number(c.end.toFixed(4)), c.text]);
  const has = (s: number, e: number, t: string) => out.some((r: any[]) => Math.abs(r[0] - s) < 1e-6 && Math.abs(r[1] - e) < 1e-6 && r[2] === t);
  assert.ok(has(0, 6, 'A'), 'A 铺满 clip-0 内容→成片正放前半段 [0,6]（倒放后半段在其后·不背字幕）');
  assert.ok(has(12, 16, 'B'), 'B 铺满 clip-1→接在 clip-0 的输出时长 12 秒(正放+倒放)之后，落 [12,16]（推进量含倒放半段·其后字幕整体顺延）');
  assert.ok(has(2, 4, 'C'), 'C 在 clip-0 内[2,4]→片内偏移按原速映射，落成片前半段 [2,4]（来回循环只翻倍·字幕只落正放前半段）');
  // 倒放的后半段 [6,12) 绝不冒出任何字幕（片内映射 (s−vStart)/rate 天然只覆盖 [0,6) 前半段）
  assert.ok(!out.some((r: any[]) => r[0] >= 6 - 1e-6 && r[0] < 12 - 1e-6), '倒放后半段 [6,12) 里绝不落任何字幕（字幕只在正放前半段·倒放段是镜像画面·不重复念字幕）');

  // 对照：把来回循环摘掉，B 应回到 [6,10]——证明顺延确由「来回循环翻倍了输出时长」引起、这一处修对了
  const p2 = T.removeClipEffect(p, 'v0', 'boomerang');
  const out2 = exportSubtitleCues(p2).map((c: any) => [Number(c.start.toFixed(4)), Number(c.end.toFixed(4)), c.text]);
  assert.ok(out2.some((r: any[]) => Math.abs(r[0] - 6) < 1e-6 && Math.abs(r[1] - 10) < 1e-6 && r[2] === 'B'), '摘掉来回循环后 B 回到 [6,10]（无倒放半段·推进量＝时间线时长·与旧行为一致·零回归）');
});

test('智能剪辑·EDL 落时间轴（studio-edl.applyEdlToTimeline）：cut 按 源→时间线 映射作用到所有轨、画面/字幕一起压实不错位；speed/highlight/chapter 本期不动只计数；纯不可变', async () => {
  const { createProject, addTrack, addClip, addSubtitleTrack, totalDuration } = await import('../../frontend/src/utils/timeline.js');
  const { applyEdlToTimeline, summarizeEdl } = await import('../../frontend/src/utils/studio-edl.js');

  // 造工程：录像整段 clip-0 时间线[0,12] 源[0,12] + 四句字幕（各落在 cut 的不同关系上）。
  let p = createProject(1280, 720);
  const vt = addTrack(p, 'video');
  p = vt.project;
  p = addClip(p, vt.trackId, { id: 'clip-0', materialId: 'm', start: 0, duration: 12, inPoint: 0 });
  //   E 在 cut 前[0.5,1.5]；F 跨 cut[1,3]；G 整段在 cut 内[2.5,3.5]（应删）；H 在 cut 后[6,8]（应同步左移）。
  p = addSubtitleTrack(p, [
    { start: 0.5, end: 1.5, text: 'E' },
    { start: 1, end: 3, text: 'F' },
    { start: 2.5, end: 3.5, text: 'G' },
    { start: 6, end: 8, text: 'H' },
  ]).project;
  const before = JSON.parse(JSON.stringify(p)); // 纯度快照

  // 应用一个 cut [2000,4000]ms（源秒 2..4）。
  const q = applyEdlToTimeline(p, [{ segId: 's1', start: 2000, end: 4000, action: 'cut' }] as any);
  assert.deepEqual(p, before, 'applyEdlToTimeline 必须纯不可变：原工程不得被就地修改');

  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  // 视频轨：clip-0 断成 [0,2]src0 与 压实后[2,10]src4（跳过被剪的源 2..4）。
  const vclips = q.tracks.find((t: any) => t.kind === 'video')!.clips;
  assert.equal(vclips.length, 2, '录像被 cut 断成两片');
  assert.ok(near(vclips[0].start, 0) && near(vclips[0].duration, 2) && near(vclips[0].inPoint, 0), '第一片 时间线[0,2] 源起点0');
  assert.ok(near(vclips[1].start, 2) && near(vclips[1].duration, 8) && near(vclips[1].inPoint, 4), '第二片 压实到[2,10]、源起点跳到4（跳过被剪的源2..4）');
  assert.ok(near(totalDuration(q), 10), '总时长 12→10（剪掉2秒）');
  assert.notEqual(vclips[0].id, vclips[1].id, '断成的两片 id 必须不同（撑撤销/选中定位）');

  // 字幕轨：E 不动；F 跨 cut 只留 cut 前半段[1,2]；G 整段在 cut 内被删；H 与画面同步左移到[4,6]。
  const tclips = q.tracks.find((t: any) => t.kind === 'text')!.clips;
  const sub = (txt: string) => tclips.filter((c: any) => c.text === txt);
  assert.ok(sub('E').length === 1 && near(sub('E')[0].start, 0.5) && near(sub('E')[0].duration, 1), 'E 在 cut 前不动 [0.5,1.5]');
  assert.ok(sub('F').length === 1 && near(sub('F')[0].start, 1) && near(sub('F')[0].start + sub('F')[0].duration, 2), 'F 裁到 [1,2]（越过 cut 起点的部分随画面一起剪掉）');
  assert.equal(sub('G').length, 0, 'G 整段落在剪掉区间 → 随画面一起删掉（绝不留下无处安放的字幕）');
  assert.ok(sub('H').length === 1 && near(sub('H')[0].start, 4) && near(sub('H')[0].duration, 2), 'H 与画面同步左移到压实 [4,6]（字幕不脱离画面）');

  // 多 cut 乱序 + 重叠：合并去重、结果与排序无关。
  const q2 = applyEdlToTimeline(p, [
    { segId: 'b', start: 8000, end: 10000, action: 'cut' },
    { segId: 'a', start: 2000, end: 4000, action: 'cut' },
    { segId: 'a2', start: 3000, end: 4000, action: 'cut' }, // 与 a 重叠 → 合并不重复剪
  ] as any);
  assert.ok(near(totalDuration(q2), 8), '两段不重叠 cut（2..4、8..10 各2秒）→ 12-4=8 秒（重叠部分不重复剪）');

  // inPoint≠0 的录像（已裁头·覆盖源 3..12）：证 源→时间线 映射用 inPoint 换算正确。
  let p3 = createProject(1280, 720);
  const vt3 = addTrack(p3, 'video');
  p3 = vt3.project;
  p3 = addClip(p3, vt3.trackId, { id: 'c', materialId: 'm', start: 0, duration: 9, inPoint: 3 });
  const q3 = applyEdlToTimeline(p3, [{ segId: 's', start: 5000, end: 7000, action: 'cut' }] as any); // 源秒 5..7 ∈ [3,12]
  const v3 = q3.tracks[0].clips;
  assert.equal(v3.length, 2, '裁过头的录像也被 cut 断成两片');
  assert.ok(near(v3[0].start, 0) && near(v3[0].duration, 2) && near(v3[0].inPoint, 3), '第一片 时间线[0,2] 源3..5');
  assert.ok(near(v3[1].start, 2) && near(v3[1].duration, 5) && near(v3[1].inPoint, 7), '第二片 压实[2,7] 源7..12（映射用 inPoint 换算正确）');

  // speed/highlight/chapter/keep 本期不动·只计数（诚实边界 v1：Clip 无变速/标记字段，绝不假装已应用）。
  const segsMark = [
    { segId: 'k', start: 0, end: 1000, action: 'keep' },
    { segId: 'sp', start: 1000, end: 2000, action: 'speed', factor: 2 },
    { segId: 'hl', start: 2000, end: 3000, action: 'highlight' },
    { segId: 'ch', start: 3000, end: 3001, action: 'chapter' },
  ];
  const qMark = applyEdlToTimeline(p, segsMark as any);
  assert.ok(near(totalDuration(qMark), totalDuration(p)), 'speed/highlight/chapter/keep 都不改时间线时长（v1 不自动应用变速/标记）');
  assert.deepEqual(qMark.tracks, p.tracks, '没有 cut → 时间线一字不改');

  const sm = summarizeEdl(segsMark as any);
  assert.deepEqual(
    [sm.cuts, sm.cutMs, sm.speed, sm.highlight, sm.chapter, sm.kept],
    [0, 0, 1, 1, 1, 1],
    '概览计数：cut0/剪0ms/变速1/高亮1/章节1/keep1',
  );
  const smOv = summarizeEdl([
    { segId: 'x', start: 2000, end: 5000, action: 'cut' },
    { segId: 'y', start: 3000, end: 4000, action: 'cut' },
  ] as any);
  assert.equal(smOv.cuts, 2, '概览：cut 原始条数 2');
  assert.equal(smOv.cutMs, 3000, '概览：剪掉总毫秒按合并后算=3000（重叠不重复计，防谎报剪了4000）');

  // 边界：无视频轨（无 源→时间线 锚点）/ 空 EDL → 原样返回，绝不产空时间线。
  const noVid = createProject(100, 100);
  assert.deepEqual(applyEdlToTimeline(noVid, [{ segId: 'c', start: 0, end: 1000, action: 'cut' }] as any), noVid, '无视频轨 → 原样返回');
  assert.deepEqual(applyEdlToTimeline(p, []), p, '空 EDL → 原样返回');
});

test('智能剪辑·客户端抽帧计划规整（studio-frames 纯函数）：抽帧点升序/去近重复/夹片长/限帧数（Infinity 时长不夹）；目标尺寸长边压 768 保比例', async () => {
  const { normalizeSeekTimesMs, frameTargetSize, DEFAULT_MAX_FRAMES } = await import('../../frontend/src/utils/studio-frames.js');

  // 基本：都在片长内，原样（15s 片长，末尾留 40ms 余量→上限 14960）。
  assert.deepEqual(normalizeSeekTimesMs([0, 6000, 12000], 15), [0, 6000, 12000], '都在片长内 → 原样保留');
  // 夹片长：超出的点压回 14960（绝不 seek 到片尾外）。
  assert.deepEqual(normalizeSeekTimesMs([0, 6000, 20000], 15), [0, 6000, 14960], '超片长的点夹回 片长-40ms');
  // 乱序 → 升序。
  assert.deepEqual(normalizeSeekTimesMs([12000, 0, 6000], 15), [0, 6000, 12000], '乱序 → 升序');
  // 去近重复（默认 200ms 阈值）：100 与 0 太近被合掉。
  assert.deepEqual(normalizeSeekTimesMs([0, 100, 6000], 15), [0, 6000], '相邻<200ms 的近重复点合并');
  // NaN 过滤、负数夹到 0。
  assert.deepEqual(normalizeSeekTimesMs([NaN, -500, 6000], 15), [0, 6000], 'NaN 丢弃、负数夹到 0');
  // 片长不可信（Infinity / NaN / 缺省）→ 不夹，信引擎计划（MediaRecorder WebM 时长常报 Infinity）。
  assert.deepEqual(normalizeSeekTimesMs([0, 6000, 99000], Infinity), [0, 6000, 99000], 'Infinity 时长 → 不夹');
  assert.deepEqual(normalizeSeekTimesMs([0, 6000, 99000]), [0, 6000, 99000], '缺省时长 → 不夹');
  // 空/空值 → 空。
  assert.deepEqual(normalizeSeekTimesMs([], 15), [], '空计划 → 空');
  assert.deepEqual(normalizeSeekTimesMs(null as any, 15), [], 'null → 空');

  // 限帧数：100 点 → ≤上限、且保头保尾、升序不重复。
  const many = Array.from({ length: 100 }, (_, i) => i * 1000);
  const capped = normalizeSeekTimesMs(many, Infinity, { maxFrames: 40 });
  assert.ok(capped.length <= 40 && capped.length >= 39, `超上限等距抽稀到约 40（实得 ${capped.length}）`);
  assert.equal(capped[0], 0, '抽稀保留最前一帧');
  assert.equal(capped[capped.length - 1], 99000, '抽稀保留最后一帧（不砍尾巴丢后半段画面）');
  for (let i = 1; i < capped.length; i += 1) assert.ok(capped[i] > capped[i - 1], '抽稀后仍严格升序不重复');
  assert.equal(DEFAULT_MAX_FRAMES, 40, '前端抽帧上限与引擎 studio.DEFAULT_MAX_FRAMES 同口径=40');

  // 目标尺寸：长边压到 768、保持比例、取整。
  assert.deepEqual(frameTargetSize(1920, 1080, 768), { w: 768, h: 432 }, '横 1920×1080 → 768×432');
  assert.deepEqual(frameTargetSize(1080, 1920, 768), { w: 432, h: 768 }, '竖 1080×1920 → 432×768（长边才是被压的那条）');
  assert.deepEqual(frameTargetSize(1000, 1000, 768), { w: 768, h: 768 }, '方 1000×1000 → 768×768');
  assert.deepEqual(frameTargetSize(640, 360, 768), { w: 640, h: 360 }, '本就小于上限 → 原样不放大');
  assert.deepEqual(frameTargetSize(0, 0, 768), { w: 0, h: 0 }, '源尺寸不可信(0) → {0,0}=用原生尺寸');
  assert.deepEqual(frameTargetSize(NaN, 720, 768), { w: 0, h: 0 }, '源尺寸 NaN → {0,0}');
});

test('智能剪辑·「一键智能剪辑」全链接线：抽帧→analyze→edit→EDL 复核→落时间轴(可撤销)·先复核后应用(绝不自动改)·降级如实标源', () => {
  // 2.5(c) 红线：这颗按钮必须真串起「取抽帧计划→客户端抽帧→逐帧识图对齐→对话模型出 EDL→复核卡→确认才落时间轴」整条链，
  //   且落时间轴走 commit(applyEdlToTimeline(...))＝一次可撤销的整份替换（与手动编辑同一撤销栈）。
  //   诚实红线：分析出的清单先进复核卡给用户看清（剪几段·约剪多少·成片多长·AI 生成还是降级），确认「应用到时间线」才改——绝不自动改；
  //   对话模型没就绪则按钮置灰指路。改前必红：这条端到端接线此刻还不存在。

  // ① 前端桥：studioAnalyze/studioEdit 打到正确端点
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/studioAnalyze[\s\S]{0,200}apiPost<[^>]*>\(\s*['"]\/api\/studio\/analyze['"]/.test(api), 'studioAnalyze 必须 POST /api/studio/analyze');
  assert.ok(/studioEdit[\s\S]{0,200}apiPost<[^>]*>\(\s*['"]\/api\/studio\/edit['"]/.test(api), 'studioEdit 必须 POST /api/studio/edit');

  // ② 后端路由：/analyze、/edit 各转发给对应引擎子命令（鉴权+权限已在别处测）
  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/\.post\(\s*['"]\/analyze['"][\s\S]{0,1200}['"]studio-analyze['"]/.test(routes), '/analyze 必须转发引擎 studio-analyze');
  assert.ok(/\.post\(\s*['"]\/edit['"][\s\S]{0,1200}['"]studio-edit['"]/.test(routes), '/edit 必须转发引擎 studio-edit');

  // ③ 引擎命令：两颗子命令真注册（rule 7e·全链真存在）
  const cli = readCliSrc();
  assert.ok(/add_parser\(\s*['"]studio-analyze['"]/.test(cli) && /def\s+cmd_studio_analyze\s*\(/.test(cli), '引擎必须有 studio-analyze 子命令');
  assert.ok(/add_parser\(\s*['"]studio-edit['"]/.test(cli) && /def\s+cmd_studio_edit\s*\(/.test(cli), '引擎必须有 studio-edit 子命令');
  assert.ok(/def\s+plan_frame_sampling\s*\(/.test(readStudioCoreSrc()), '引擎 studio 必须有 plan_frame_sampling（抽帧计划）');

  // ④ StudioEditor.vue：引入四个纯核/桥 + doAiSmartCut 按序串起四步 + 落时间轴走 commit(applyEdlToTimeline)
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*applyEdlToTimeline[^}]*\}\s+from\s+['"]\.\.\/utils\/studio-edl['"]/.test(ed), 'StudioEditor 必须引入 applyEdlToTimeline');
  assert.ok(/import\s+\{[^}]*summarizeEdl[^}]*\}\s+from\s+['"]\.\.\/utils\/studio-edl['"]/.test(ed), 'StudioEditor 必须引入 summarizeEdl（复核卡诚实计数）');
  assert.ok(/import\s+\{[^}]*extractFramesFromVideoUrl[^}]*\}\s+from\s+['"]\.\.\/utils\/studio-frames['"]/.test(ed), 'StudioEditor 必须引入 extractFramesFromVideoUrl（客户端抽帧）');
  assert.ok(/studioAnalyze/.test(ed) && /studioEdit/.test(ed), 'StudioEditor 必须引入 studioAnalyze/studioEdit');
  // 2.6 拆分后：doAiSmartCut 只取抽帧计划(免费)→写预确认卡；confirmAiCut(用户点「开始」后)才按序 抽帧→analyze(识图)→edit(出 EDL)
  assert.ok(
    /async function doAiSmartCut\(\)[\s\S]{0,1400}studioAnalyze\([\s\S]{0,500}aiCutPreflight\.value\s*=\s*\{/.test(ed),
    'doAiSmartCut 必须先取抽帧计划(studioAnalyze·免费不花额度)、据此写预确认卡 aiCutPreflight（先估后花）',
  );
  assert.ok(
    /async function confirmAiCut\(\)[\s\S]{0,1500}extractFramesFromVideoUrl\([\s\S]{0,800}studioAnalyze\([\s\S]{0,900}studioEdit\(/.test(ed),
    'confirmAiCut(用户确认后)必须按序串起 extractFramesFromVideoUrl(客户端抽帧)→studioAnalyze(识图对齐)→studioEdit(出 EDL)',
  );

  // ⑤ 先复核后应用：分析只写复核卡（aiCutReview），落时间轴是另一颗按钮触发的 applyAiCut，且走 commit(applyEdlToTimeline)＝可撤销
  assert.ok(/aiCutReview\.value\s*=\s*\{/.test(ed), 'doAiSmartCut 分析结果必须先落进复核卡 aiCutReview（不是直接改时间线）');
  assert.ok(/function applyAiCut\(\)[\s\S]{0,900}applyEdlToTimeline\([\s\S]{0,300}commit\(p\)/.test(ed), '「应用到时间线」必须走 applyEdlToTimeline + commit＝一次可撤销的整份替换（先落字幕再剪辑·同一撤销栈）');
  // ✨ 主按钮触发的是分析(doAiSmartCut)、且对话模型没就绪就置灰——绝不一键就自动剪
  assert.ok(/se-op-primary[\s\S]{0,260}capDialogue && capDialogue\.ready[\s\S]{0,140}doAiSmartCut/.test(ed), '✨ 主按钮必须 @click=doAiSmartCut（先分析出复核卡）且 capDialogue 未就绪即置灰');
  assert.ok(/@click="applyAiCut"[\s\S]{0,40}应用到时间线/.test(ed), '「应用到时间线」按钮必须绑定 applyAiCut（确认才落地·与分析分开）');

  // ⑥ 降级如实标源（三档）：AI 生成 vs 降级·光标空闲段 vs 降级·剪停顿，用户一眼看清这份清单从哪来
  assert.ok(/aiCutReview\.source === 'ai'\s*\?\s*'is-ai'\s*:\s*'is-fallback'/.test(ed), '复核卡来源标必须按 source 上 is-ai/is-fallback 样式');
  assert.ok(/aiCutSrcLabel\s*=\s*computed\(/.test(ed), '复核卡来源文字必须由 aiCutSrcLabel 计算属性给（单处映射三档来源）');
  assert.ok(/AI 生成/.test(ed) && /降级 · 光标空闲段/.test(ed) && /降级 · 剪停顿/.test(ed), 'aiCutSrcLabel 必须齐三档：AI 生成 / 降级 · 光标空闲段 / 降级 · 剪停顿');
});

test('智能剪辑·降级链(2.7)全链接线：模型不可用/产不出合法清单 → 光标空闲段 → 剪停顿 → 如实告知（绝不编造·空清单不冒功）', () => {
  // 2.7 红线（设计说明书 §9.2 降级链）：AI 不可用或多次不合法时，先『光标空闲段自动剪辑』，再退『剪停顿』（凭语音时间轴估算），
  //   两样都没有则如实报错、绝不编造剪辑清单。诚实红线：空清单文案不得冒称「AI 看完整段」（两种降级根本没跑 AI）。
  const studioCore = readStudioCoreSrc().replace(/\r\n/g, '\n');
  const cli = readCliSrc();
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 引擎纯核：剪停顿 silence_auto_edl 真存在（凭语音时间轴，只剪句间、不动头尾）
  assert.ok(/def\s+silence_auto_edl\s*\(/.test(studioCore), '引擎 studio 必须有 silence_auto_edl（降级末档·剪停顿）');
  assert.ok(/DEFAULT_MIN_SILENCE_MS\s*=/.test(studioCore), '引擎 studio 必须有 DEFAULT_MIN_SILENCE_MS（剪停顿阈值）');

  // ② 引擎接线：cmd_studio_edit 的降级要串成链——先 idle_auto_edl、再 silence_auto_edl，最后 error（绝不编造）
  const edit = (cli.match(/def cmd_studio_edit\([\s\S]*?\n\ndef /) || [''])[0];
  assert.ok(edit.length > 0, '必须能取到 cmd_studio_edit 函数体');
  assert.ok(/idle_auto_edl\([\s\S]*?silence_auto_edl\(/.test(edit), '降级链必须先试光标空闲段(idle_auto_edl)、再退剪停顿(silence_auto_edl)');
  assert.ok(/silence-fallback/.test(edit), '降级链必须能标出 silence-fallback 来源');
  assert.ok(/绝不编造/.test(edit) && /"type":\s*"error"/.test(edit), '两样都没有时必须如实报错（绝不编造剪辑清单）');

  // ③ 前端类型：edit 结果来源联合类型必须补上 silence-fallback
  assert.ok(/source:\s*'ai'\s*\|\s*'idle-fallback'\s*\|\s*'silence-fallback'/.test(api), 'StudioEditResult.source 必须含 silence-fallback');

  // ④ 前端诚实文案：空清单文案由 aiCutEmptyLead 计算属性给，且降级档不得说「AI 看完整段」
  assert.ok(/aiCutEmptyLead\s*=\s*computed\(/.test(ed), '空清单文案必须由 aiCutEmptyLead 计算属性给（按来源分别措辞）');
  const emptyLead = (ed.match(/aiCutEmptyLead\s*=\s*computed\(\(\)\s*=>\s*\{[\s\S]*?\}\);/) || [''])[0];
  assert.ok(emptyLead.length > 0, '必须能取到 aiCutEmptyLead 计算属性体');
  assert.ok(/silence-fallback/.test(emptyLead) && /idle-fallback/.test(emptyLead), 'aiCutEmptyLead 必须分别处理两种降级来源');
  assert.ok(/AI 看完整段/.test(emptyLead), 'aiCutEmptyLead 仅在真跑过 AI（默认档）才可说「AI 看完整段」');
});

test('录屏创作·2.6 操作留痕 StudioAuditStore 真跑：环形上限/最新在前/limit/隐私截断/写失败 best-effort 不抛', () => {
  // 2.6 服务端「操作留痕审计」的行为红线，真建 store 跑一遍（rule 7e·纯逻辑真跑·临时目录跑完自清）：
  //   最新在前、每工作区环形封顶、按工作区隔离、空动作/空工作区不记、隐私截断、写失败绝不拖垮主流程。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-studio-audit-'));
  try {
    const store = new StudioAuditStore(dir);
    assert.deepEqual(store.list('u1'), [], '没记过应回空数组');
    store.record('u1', 'analyze', '逐帧识图 12 帧');
    store.record('u1', 'edit', '剪辑推理 1 次');
    const l = store.list('u1');
    assert.equal(l.length, 2);
    assert.equal(l[0].action, 'edit', '最新在前（unshift）');
    assert.equal(l[1].action, 'analyze');
    assert.ok(typeof l[0].at === 'number' && l[0].at > 0, '每条带时刻 at');
    assert.deepEqual(store.list('u2'), [], '按工作区隔离：u2 看不到 u1 的');
    store.record('u1', '', '空动作码不该记');
    assert.equal(store.list('u1').length, 2, '空 action 不记（防御）');
    store.record('', 'analyze', 'x');
    assert.deepEqual(store.list(''), [], '空工作区不记');
    assert.equal(store.list('u1', 1).length, 1, 'limit=1 只回最新一条');
    assert.equal(store.list('u1', 1)[0].action, 'edit', 'limit 回的是最新那条');
    // 环形上限：狂记 150 条，只留最后 100 条、最新在前、超出截掉最老的
    for (let i = 0; i < 150; i += 1) store.record('ring', 'analyze', 'n' + i);
    const r = store.list('ring');
    assert.equal(r.length, 100, '环形上限封顶 100 条');
    assert.equal(r[0].detail, 'n149', '最新在前');
    assert.equal(r[99].detail, 'n50', '超出截掉最老的');
    // 隐私+防膨胀：超长 action/detail 各被截短
    store.record('clamp', 'x'.repeat(200), 'y'.repeat(200));
    const c = store.list('clamp')[0];
    assert.ok(c.action.length <= 32, 'action 截到 ≤32');
    assert.ok(c.detail.length <= 80, 'detail 截到 ≤80');
    // best-effort：让底层写盘必失败（把一个「文件」当数据根，mkdir 必炸）→ record 也绝不抛回主流程
    const asFile = path.join(dir, 'iamafile');
    fs.writeFileSync(asFile, 'x');
    const bad = new StudioAuditStore(asFile);
    assert.doesNotThrow(() => bad.record('u', 'analyze', 'x'), 'record 写失败也绝不抛回主流程（best-effort·审计写挂不能拖垮一次正常出片）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('录屏创作·2.6 危险动作确认与留痕全链接线：高消耗预确认+删除两步确认(前端)·各高消耗端点留痕+GET /audit(后端)·只记真花额度的·隐私不含素材', () => {
  // 2.6 红线：
  //  (前端) 一键智能剪辑＝高消耗动作（逐帧识图最多几十次 + 1 次剪辑推理），动手花额度前必先「预计消耗」预确认；删除工程永久不可撤销，必两步确认。
  //  (后端) 每一次真花了模型额度的高消耗智能动作留一份可回看审计（动作码 + 一句人话消耗 + 时刻）；隐私红线＝绝不记任何素材。
  //  诚实红线：没真花额度的动作绝不记（取抽帧计划 / 纯分段排版 / 降级光标空闲段都不耗模型 → 不记）。改前必红：这些接线此刻还不存在。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 高消耗预确认卡：先估后花——doAiSmartCut 只取计划写 aiCutPreflight（链已在 2.5(c) 测），这里断卡片与两颗按钮 + 主按钮防重复点
  assert.ok(/const aiCutPreflight = ref/.test(ed), '必须有 aiCutPreflight 预确认状态');
  assert.ok(/v-if="aiCutPreflight"[\s\S]{0,900}confirmAiCut/.test(ed), '预确认卡必须给「开始智能剪辑」→confirmAiCut（用户确认才真花额度）');
  assert.ok(/@click="cancelAiCutPreflight"/.test(ed) && /function cancelAiCutPreflight\(\)/.test(ed), '预确认卡必须能「取消」（没花额度就撤下）');
  assert.ok(/aiCutPreflight[\s\S]{0,500}frameCount/.test(ed), '预确认卡必须如实显示预计逐帧识图的帧数 frameCount');
  assert.ok(/对话大模型/.test(ed), '预确认必须讲清会用到「对话大模型」额度');
  assert.ok(/se-op-primary[\s\S]{0,200}aiCutPreflight[\s\S]{0,120}doAiSmartCut/.test(ed), '✨ 主按钮 disabled 必须含 aiCutPreflight（预确认在时不能重复点出第二趟）');

  // ② 删除工程两步确认：点一下只亮「删除？」，确认才真删（confirmDeleteProject→studioDeleteProject）
  assert.ok(/const pendingDeleteId = ref/.test(ed), '必须有 pendingDeleteId 两步确认状态');
  assert.ok(/pendingDeleteId === p\.id[\s\S]{0,400}confirmDeleteProject\(p\.id\)/.test(ed), '「删除？」确认按钮必须调 confirmDeleteProject（第二步才真删）');
  assert.ok(/@click="pendingDeleteId = p\.id"/.test(ed), '第一次点「删除」只设 pendingDeleteId（不直接删）');
  assert.ok(/async function confirmDeleteProject\([\s\S]{0,200}studioDeleteProject\(/.test(ed), 'confirmDeleteProject 必须真调 studioDeleteProject 永久删除');
  assert.ok(/删除？/.test(ed), '两步确认必须显示「删除？」提示');

  // ③ 后端审计模块：StudioAuditStore 独立文件·环形上限·record 最新在前·best-effort·隐私红线
  const audit = fs.readFileSync(new URL('../src/studio/audit.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/class StudioAuditStore/.test(audit), '必须有 StudioAuditStore');
  assert.ok(/studio-audit\.json/.test(audit), '审计走独立文件 studio-audit.json（与工程存档分家·热路径不碰）');
  assert.ok(/record\s*\([\s\S]{0,600}unshift/.test(audit), 'record 必须最新在前（unshift）');
  assert.ok(/MAX_ENTRIES[\s\S]{0,200}length = MAX_ENTRIES/.test(audit), '必须环形上限：超出截掉最老的');
  assert.ok(/catch[\s\S]{0,200}log\.warn/.test(audit), 'record 必须 best-effort（写失败只告警、绝不抛回主流程）');
  assert.ok(/绝不.*素材|素材.*绝不/.test(audit), '审计必须白纸黑字写明隐私红线：绝不记任何素材');

  // ④ 路由接线：createStudioRouter 收 audit + GET /audit + 各高消耗端点 record（只在真花额度的分支记）
  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import\s+type\s+\{\s*StudioAuditStore\s*\}\s+from\s+['"]\.\/audit\.js['"]/.test(routes), 'routes 必须引入 StudioAuditStore 类型');
  assert.ok(/function createStudioRouter\([\s\S]{0,200}audit\?\s*:\s*StudioAuditStore/.test(routes), 'createStudioRouter 必须收 audit 参数');
  assert.ok(/\.get\(\s*['"]\/audit['"][\s\S]{0,400}audit[\s\S]{0,120}\.list\(/.test(routes), '必须有 GET /audit 回本工作区留痕（只读可审计）');
  assert.ok(/['"]studio-cover['"]\s*\?\s*['"]cover['"]/.test(routes), '封面真出图记 cover（海报记 poster）');
  assert.ok(/audit\?\.record\([^)]*['"]analyze['"][\s\S]{0,40}逐帧识图/.test(routes), '逐帧识图记 analyze + 帧数');
  assert.ok(/audit\?\.record\([^)]*['"]edit['"]/.test(routes), 'AI 剪辑推理记 edit');
  assert.ok(/audit\?\.record\([^)]*['"]subtitle['"]/.test(routes), '录音转字幕记 subtitle');
  // 诚实红线：只在真花额度的分支记——edit 仅 source==='ai'、analyze 仅 hasFrames、subtitle 仅 !hasSegments
  assert.ok(/source === 'ai'[\s\S]{0,120}audit\?\.record\([^)]*['"]edit['"]/.test(routes), 'edit 只在走了 AI 推理(source==ai)时记（降级光标空闲段不耗模型·不记）');
  assert.ok(/if \(hasFrames\)[\s\S]{0,160}audit\?\.record\([^)]*['"]analyze['"]/.test(routes), 'analyze 只在真给帧识图时记（取抽帧计划/仅语音对齐不耗模型·不记）');
  assert.ok(/if \(!hasSegments\)[\s\S]{0,140}audit\?\.record\([^)]*['"]subtitle['"]/.test(routes), 'subtitle 只在录音转字幕(走 ASR)时记（纯分段排版不耗模型·不记）');

  // ⑤ bootstrap 接线：真 new StudioAuditStore 并传进 createStudioRouter（rule 7e·全链真接上）
  const boot = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/new StudioAuditStore\(/.test(boot), 'bootstrap 必须 new StudioAuditStore');
  assert.ok(/createStudioRouter\([^)]*studioAuditStore/.test(boot), 'bootstrap 必须把 studioAuditStore 传进 createStudioRouter');
});

test('录屏创作·画布竖/横切换全链接线：api/routes/cli/screencut 都带 canvas·StudioEditor 有方向选择器且导出真按画布出片', () => {
  // C 的红线：预览随画布比例变 + 导出真按目标画布出片。只改预览、导出照旧＝半截假功能（违背诚实），不许。
  //   改前必红：这些跨层接线此刻都还不存在。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/studioTimelineExport[\s\S]{0,1600}canvas/.test(api), 'studioTimelineExport 必须把 canvas 带上后端（导出真按目标画布出片）');

  const routes = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/\/timeline-export[\s\S]{0,3500}canvas/.test(routes), '/timeline-export 必须接收 canvas 并转发给引擎子进程');

  const cli = readCliSrc();
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,1600}normalize_export_canvas\s*\(/.test(cli), 'cli 导出处理器必须用 screencut.normalize_export_canvas 归一 canvas');
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2100}canvas\s*=\s*canvas/.test(cli), 'cli 必须把归一后的 canvas 传进 export_segments');

  const cut = readScreencutSrc();
  assert.ok(/def\s+build_canvas_vfilter\s*\(/.test(cut), 'screencut 必须有 build_canvas_vfilter（竖/横/方装框滤镜）');
  assert.ok(/def\s+normalize_export_canvas\s*\(/.test(cut), 'screencut 必须有 normalize_export_canvas（脏输入归一/兜底原尺寸）');
  assert.ok(/def\s+build_concat_filter\s*\([^)]*canvas/.test(cut), 'build_concat_filter 必须接受 canvas 参数（有画布则末尾套装框滤镜）');
  assert.ok(/def\s+export_segments\s*\([^)]*canvas/.test(cut), 'export_segments 必须接受 canvas 参数');
  // contain＝等比缩+补黑边不裁切；cover＝等比放+裁切铺满
  assert.ok(/force_original_aspect_ratio=decrease[\s\S]{0,80}pad=/.test(cut), 'contain 必须 scale(decrease)+pad 补黑边（不裁切·横转竖不丢内容）');
  assert.ok(/force_original_aspect_ratio=increase[\s\S]{0,80}crop=/.test(cut), 'cover 必须 scale(increase)+crop 裁切铺满（不留黑边）');
  // blur＝画面完整居中不裁切，留白处用同一画面放大模糊铺底（主流剪辑式模糊铺满·不留黑边也不丢内容）
  assert.ok(/split\[[\s\S]{0,240}gblur=sigma=[\s\S]{0,240}overlay=/.test(cut), '模糊铺满必须 split→放大模糊铺底(gblur)+缩放前景 overlay 居中（不留黑边也不裁切内容）');
  assert.ok(/normalize_export_canvas[\s\S]{0,400}["']blur["']/.test(cut), 'normalize_export_canvas 必须认 blur 档（脏输入归一时把 blur 当合法 fit 收下·别退成 contain）');
  assert.ok(/['"]blur['"]/.test(routes), 'routes canvas fit 白名单必须放行 blur（模糊铺满能一路传到引擎·不被后端拦成 contain）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*canvasPresetSize[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), 'StudioEditor 必须引入 canvasPresetSize');
  assert.ok(/import\s+\{[^}]*setCanvas[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), 'StudioEditor 必须引入 setCanvas');
  assert.ok(/竖版/.test(ed) && /横版/.test(ed), '必须有竖版/横版切换选项（用户看得见的方向选择器）');
  assert.ok(/setCanvas\s*\(/.test(ed), '切方向必须真调 setCanvas 改画布（可撤销·单一可信来源）');
  // 导出清晰度档 1080P/2K/4K（用户 2026-07-18「导出横版竖版的 2K/4K 高清视频」）：横/竖/方画布给出清晰度选择器·真改画布尺寸·「原始」不吃这档
  assert.ok(/import\s+\{[^}]*CanvasResTier[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), 'StudioEditor 必须引入 CanvasResTier 类型（清晰度档）');
  assert.ok(/const\s+CANVAS_RES\s*:/.test(ed), '必须有 CANVAS_RES 清晰度档列表（1080P/2K/4K 按钮源）');
  assert.ok(/1080P/.test(ed) && /['"]2k['"]/.test(ed) && /['"]4k['"]/.test(ed), '清晰度档必须含 1080P/2K/4K 三档（用户看得见的分辨率选择）');
  assert.ok(/清晰度/.test(ed), '必须有「清晰度」这一档标题（用户看得见的分辨率选择器）');
  assert.ok(/function\s+pickCanvasRes\s*\(\s*tier[\s\S]{0,300}canvasPresetSize\([^)]*tier\s*\)/.test(ed), '点清晰度档必须走 pickCanvasRes(tier) 按 tier 算出新画布尺寸（真按清晰度出片·非只改预览）');
  assert.ok(/pickCanvasRes\s*\(\s*cr\.key\s*\)/.test(ed), '清晰度按钮必须点它就 pickCanvasRes(cr.key)（真切换·可撤销·单一可信来源）');
  assert.ok(/const\s+activeCanvasRes\s*=\s*computed/.test(ed), 'activeCanvasRes 必须从项目画布派生（撤销/重做后清晰度高亮自然回退）');
  assert.ok(/activeCanvasKind[^\n]*!==\s*['"]source['"]/.test(ed), '「原始」画布不显清晰度档（原始按源真实分辨率导出·不吃这档）');
  assert.ok(/runExport[\s\S]{0,1200}canvas/.test(ed), '导出必须把当前画布 canvas 带给 studioTimelineExport（真按画布出片·不是只改预览）');
  assert.ok(/object-fit|objectFit/.test(ed), '预览 <video> 必须按 fit 反映适应/填满（object-fit 随 fit 变）');
  // 模糊铺满：用户看得见的档位按钮 + 预览真所见即所得（第二层模糊背景视频跟随前景·不是拿黑边糊弄）
  assert.ok(/模糊铺满/.test(ed), '必须有「模糊铺满」档位按钮（用户看得见的第三种画布适应方式）');
  assert.ok(/pickCanvasFit\s*\(\s*['"]blur['"]\s*\)/.test(ed), '点「模糊铺满」必须 pickCanvasFit(\'blur\') 真改画布 fit（可撤销·单一可信来源）');
  assert.ok(/showBlurBg/.test(ed), '预览必须有 showBlurBg（仅模糊铺满档显示模糊背景层·所见即所得）');
  assert.ok(/mirrorPreviewBg/.test(ed), '模糊背景视频必须 mirrorPreviewBg 跟随前景画面（预览真反映导出效果·不是静态糊弄）');
  assert.ok(/se-preview-bg/.test(ed), '必须有 .se-preview-bg 模糊背景层（放大模糊铺在留白处·和导出成片同款效果）');
});

test('录屏创作·可编辑字幕轨烧进导出全链接线：api/routes/cli/screencut 都带 cues·StudioEditor 导出真把字幕轨重映射后交给导出（不是只叠在预览的半截假功能）', () => {
  // 红线：字幕轨若只叠在预览、导出的成片不带字幕＝半截假功能（用户以为导出就有字幕），违背诚实，不许。
  //   导出要真把字幕按「导出压缩后时间」重映射、二次 ffmpeg 硬烧进画面。改前必红：api/routes/StudioEditor 这三层的 cues 接线此刻还不存在。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/studioTimelineExport[\s\S]{0,1800}cues/.test(api), 'studioTimelineExport 必须把字幕 cues 带上后端（导出真烧字幕·不是只改预览）');

  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/\/timeline-export[\s\S]{0,4200}cues/.test(routes), '/timeline-export 必须接收 cues 并转发给引擎子进程（烧进成片）');

  const cli = readCliSrc();
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,1700}cues\s*=\s*req\.get\(\s*['"]cues['"]/.test(cli), 'cli 导出处理器必须从请求里解析 cues');
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2050}export_segments\([\s\S]{0,200}cues\s*=\s*cues/.test(cli), 'cli 必须把 cues 传进 export_segments');

  const cut = readScreencutSrc();
  assert.ok(/def\s+export_segments\s*\([^)]*cues/.test(cut), 'export_segments 必须接受 cues 参数');
  assert.ok(/def\s+normalize_export_cues\s*\(/.test(cut), 'screencut 必须有 normalize_export_cues（秒→毫秒·丢空句/非有限/end<=start·钳 start>=0·按 start 排序）');
  assert.ok(/def\s+_burn_export_subtitles\s*\(/.test(cut), 'screencut 必须有 _burn_export_subtitles（把字幕硬烧进拼好的成片）');
  // 用户 2026-07-18：字幕可在预览里拖位置/拖四角缩放 → 导出必须走**原生 ASS**（studio.cues_to_ass·PlayRes 取画幅·逐句 \pos/\fscx 精确摆放）·SRT+subtitles 滤镜那条路 \pos 不生效。
  // 抽整段函数体来断言（非贪婪停在函数结束后首个顶格行·不用「字节距离{0,N}」硬扛·docstring/函数体一长就误红——一类毛病同类处一起修）
  const burnFn = (cut.match(/def\s+_burn_export_subtitles\s*\([\s\S]*?\n(?=\S)/) || [''])[0];
  const captions = (cut.match(/def\s+subtitle_document\s*\([\s\S]*?\n(?=\S)/) || [''])[0];
  assert.ok(/ass,\s*count = subtitle_document\(cues_ms, vw, vh/.test(burnFn) && /studio\.cues_to_ass\(laid,/.test(captions), '导出要按成片尺寸把排版结果交给原生 ASS');
  assert.ok(/f\.write\(ass\)[\s\S]*render_burn_ass\(ff, video, ass_path,/.test(burnFn), '必须烧录同一份字幕文件');
  assert.ok(/_subtitle_plates\s*\(laid,/.test(captions) && /ass = ass\.replace/.test(captions), '导出需把字体与底衬合成在同一条 ASS 时间轴');
  // ★字号校准（用户 2026-07-23「导出的字比预览小一些」系统根因）：思源黑体度量太大·libass 按 0.679 渲染——Fontsize 必须乘校准比
  assert.ok(/_ASS_FONT_SIZE_RATIO\s*=\s*1\.472/.test(cut), '必须有 libass 字号校准比（思源黑体按 0.679 渲染·不校准导出字比预览小 1/3）');
  assert.ok(/font_size=round\(font_size \* _ASS_FONT_SIZE_RATIO\)/.test(cut), '烧字幕的 ASS Fontsize 必须乘校准比（与预览一样大）');
  assert.ok(/def\s+render_burn_ass[\s\S]{0,400}render_burn_subtitles\s*\(/.test(cut), 'render_burn_ass 必须落到 render_burn_subtitles（SRT 与原生 ASS 两路共用同一条 libass 烧字幕管道·只关掉 force_style 让 ASS 自己说了算·同一逻辑只留一处）');
  assert.ok(/subtitle_burn_failed/.test(cut), '烧字幕失败必须诚实回 subtitle_burn_failed（绝不悄悄产出没字幕的成片假装成功）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*exportSubtitleCues[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), 'StudioEditor 必须引入 exportSubtitleCues（把字幕轨按导出压缩时间重映射）');
  assert.ok(/runExport[\s\S]{0,2400}exportSubtitleCues\s*\(/.test(ed), '导出必须用 exportSubtitleCues 把字幕轨重映射');
  assert.ok(/runExport[\s\S]{0,2400}cues/.test(ed), '导出必须把重映射后的 cues 交给 studioTimelineExport（真烧进成片·不是只叠预览）');
});

test('录屏创作·字幕颜色/位置样式全链接线：api/routes/cli/screencut 都带 cueStyle·描边自动取对比色（黑字配白描边绝不糊成一团）·StudioEditor 导出真把用户选的颜色/位置烧进画面', () => {
  // 红线：字幕样式若只改预览、导出成片仍是老白字底部＝半截假功能（用户选了黄字顶部却没生效），违背诚实，不许。
  //   样式要一路 cueStyle 真传到 ffmpeg 的 force_style。默认白字底部＝零回归（和历史成片逐帧一致）。改前必红：api/routes/StudioEditor 这三层的 cueStyle 接线此刻还不存在。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/studioTimelineExport[\s\S]{0,2200}cueStyle/.test(api), 'studioTimelineExport 必须把字幕颜色/位置样式 cueStyle 带上后端（导出真按样式烧·不是只改预览）');

  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/\/timeline-export[\s\S]{0,5200}cueStyle/.test(routes), '/timeline-export 必须接收 cueStyle 并转发给引擎子进程');

  const cli = readCliSrc();
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2000}cue_style\s*=\s*req\.get\(\s*['"]cueStyle['"]/.test(cli), 'cli 导出处理器必须从请求里解析 cueStyle');
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2200}export_segments\([\s\S]{0,300}cue_style\s*=\s*cue_style/.test(cli), 'cli 必须把 cue_style 传进 export_segments');

  const cut = readScreencutSrc();
  assert.ok(/def\s+export_segments\s*\([^)]*cue_style/.test(cut), 'export_segments 必须接受 cue_style 参数');
  assert.ok(/def\s+build_subtitles_filter\s*\([^)]*color[^)]*position/.test(cut), 'build_subtitles_filter 必须接受 color/position');
  assert.ok(/def\s+burn_subtitles\s*\([^)]*color[\s\S]{0,40}position/.test(cut), 'burn_subtitles 必须把 color/position 透传下去');
  assert.ok(/def\s+render_burn_subtitles\s*\([^)]*color[\s\S]{0,40}position/.test(cut), 'render_burn_subtitles 必须把 color/position 透传给滤镜');
  assert.ok(/_SUBTITLE_COLORS/.test(cut), 'screencut 必须有字幕颜色档 _SUBTITLE_COLORS（白/黄/黑）');
  // 单一可信来源（同一逻辑只留一处）：颜色档权威定义搬到下层 studio.SUBTITLE_COLORS，screencut 直接别名引用——
  //   逐句内联标签（studio.cues_to_srt）与整片 force_style（screencut.build_subtitles_filter）共用同一份色表，绝不各存一份漂移。
  assert.ok(/_SUBTITLE_COLORS\s*=\s*studio\.SUBTITLE_COLORS/.test(cut), 'screencut._SUBTITLE_COLORS 必须别名引用 studio.SUBTITLE_COLORS（单一可信来源·别在两处各存一份颜色表）');
  const stu = readStudioCoreSrc();
  assert.ok(/SUBTITLE_COLORS\s*=\s*\{/.test(stu), 'studio 必须有权威字幕颜色档 SUBTITLE_COLORS（白/黄/黑·单一可信来源）');
  // 对比色描边是「读得清」的命门：黑字必须配白描边（&H00FFFFFF），绝不黑配黑糊成一团＝假功能
  assert.ok(/["']black["']\s*:\s*\(\s*["']&H00000000["']\s*,\s*["']&H00FFFFFF["']/.test(stu), '黑字必须自动配白描边（&H00FFFFFF），绝不黑配黑糊成一团');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/subColor/.test(ed), 'StudioEditor 必须有字幕颜色选择状态 subColor');
  assert.ok(/subPos/.test(ed), 'StudioEditor 必须有字幕位置选择状态 subPos');
  assert.ok(/runExport[\s\S]{0,2600}cueStyle/.test(ed), '导出必须把用户选的字幕颜色/位置样式 cueStyle 交给 studioTimelineExport（真按样式烧进成片·不是只改预览）');
});

test('录屏创作·整片输出效果（加进度条/美化衬底）套进导出全链接线：api/routes/cli/screencut 都带 outputEffects·白名单去重定序·套不上如实报错·StudioEditor 导出真把已挂整片效果交给导出（不是只改预览的半截假功能）', () => {
  // 红线：整片输出效果若只在剪辑器点亮、导出的成片没套＝半截假功能（用户以为导出就带进度条/衬底），违背诚实，不许。
  //   导出要真把已挂的整片效果在拼好成片后、烧字幕前对整片整体套一遍。改前必红：api/routes/cli/screencut 这四层的 outputEffects 接线此刻还不存在。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/studioTimelineExport[\s\S]{0,2600}outputEffects/.test(api), 'studioTimelineExport 必须把整片输出效果 outputEffects 带上后端（导出真套·不是只改预览）');
  assert.ok(/opts\.outputEffects[\s\S]{0,160}params\.outputEffects\s*=/.test(api), 'api 必须把 outputEffects 装进 _params 体头交给后端（2026-09-12 ③：查询串→体首行，撞 16KB 头上限已修；有才带·空不带·零回归）');

  const routes = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/\/timeline-export[\s\S]{0,6000}outputEffects/.test(routes), '/timeline-export 必须接收 outputEffects 并转发给引擎子进程（套进成片）');
  assert.ok(/sanitizeStudioOutputEffects\s*\(/.test(routes), 'routes 必须用 sanitizeStudioOutputEffects 洗一遍（白名单去重定序·只把引擎真能套的透过去）');
  assert.ok(/export\s+function\s+sanitizeStudioOutputEffects\s*\(/.test(routes), 'routes 必须导出 sanitizeStudioOutputEffects（可单测·模块级纯函数）');

  const cli = readCliSrc();
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2400}output_effects\s*=\s*req\.get\(\s*['"]outputEffects['"]/.test(cli), 'cli 导出处理器必须从请求里解析 outputEffects');
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2600}export_segments\([\s\S]{0,320}output_effects\s*=\s*output_effects/.test(cli), 'cli 必须把 output_effects 传进 export_segments');

  const cut = readScreencutSrc();
  assert.ok(/def\s+export_segments\s*\([^)]*output_effects/.test(cut), 'export_segments 必须接受 output_effects 参数');
  assert.ok(/def\s+normalize_output_effects\s*\(/.test(cut), 'screencut 必须有 normalize_output_effects（白名单 beautify/progress·去重·固定顺序·脏值→空）');
  assert.ok(/def\s+_apply_output_effects\s*\(/.test(cut), 'screencut 必须有 _apply_output_effects（对拼好的整片逐个套整片效果·复用 make_beautify_video/make_progress_video）');
  assert.ok(/_apply_output_effects[\s\S]{0,600}make_beautify_video[\s\S]{0,200}make_progress_video|make_beautify_video[\s\S]{0,80}make_progress_video/.test(cut), '_apply_output_effects 必须复用 make_beautify_video/make_progress_video（同一逻辑只留一处·别为导出另起炉灶）');
  assert.ok(/output_effect_failed/.test(cut), '整片效果套不上必须诚实回 output_effect_failed（绝不悄悄产出没套效果的成片假装成功）');
  // 整片效果必须在烧字幕之前套（字幕永远压最上层不被衬底缩小）——源码里 _apply_output_effects 的调用必须早于 _burn_export_subtitles
  const applyAt = cut.indexOf('applied = _apply_output_effects(out');
  const burnAt = cut.indexOf('_burn_export_subtitles(out');
  assert.ok(applyAt >= 0 && burnAt >= 0 && applyAt < burnAt, '整片输出效果必须在烧字幕之前套（先衬底/进度条·再烧字幕·字幕永远在最上层）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 导出先把整片输出效果备成一个 outputEffects 常量（单素材直传/多素材拼接两路共用·同一逻辑只留一处），再各自交给后端导出——真套进成片·不是只改预览。
  assert.ok(/runExport[\s\S]{0,2800}const\s+outputEffects\s*=\s*outputEffectList\(\s*project\.value\s*\)/.test(ed), '导出必须把已挂的整片输出效果 outputEffectList(project.value) 备成 outputEffects 常量（供两路导出共用）');
  assert.ok(/studioTimelineExport\(blobs\[0\][\s\S]{0,1000}\boutputEffects,/.test(ed), '单素材导出必须把 outputEffects 交给 studioTimelineExport（真套进成片）');
  assert.ok(/studioTimelineExportMulti\(blobs[\s\S]{0,1000}\boutputEffects,/.test(ed), '多素材导出必须把 outputEffects 交给 studioTimelineExportMulti（两路都不漏·真套进成片）');
});

test('录屏创作·去黑边＝导出时去黑边整片开关全链接线：api/routes/cli/screencut 都带 deblack·导出时探测源四周黑边、装画布之前裁掉·没黑边照常出片如实标注·StudioEditor 改成主流剪辑式项目级开关（不再点一下各自出文件的半截假功能）', () => {
  // 用户定调：所有「快捷处理」都要「实时叠加、最后一起导出」。去黑边随之从「点一下各自出文件」改成主流剪辑式项目级开关：
  //   点亮就一直挂着、导出时对你剪好的整条成片自动探测四周纯黑边、在装画布之前裁掉（先去黑边、再装画布，可与画布/别的效果叠加）。
  //   红线：勾了去黑边、导出的成片却没裁＝半截假功能，违背诚实；源本身没黑边则照常出片、report.deblack.applied=false 如实标注（绝不因勾了就报错/不产片）。
  //   改前必红：api/routes/cli/screencut 这四层的 deblack 接线、以及剪辑器的项目级开关此刻还不存在。
  const api = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/deblack\?:\s*boolean/.test(api), 'StudioTimelineExportOptions 必须有 deblack?: boolean（导出去黑边开关一路带上后端）');
  assert.ok(/opts\.deblack[\s\S]{0,160}params\.deblack\s*=\s*true/.test(api), 'api 必须把 deblack 装进 _params 体头交给后端（2026-09-12 ③：查询串→体首行；开才带·不开不带·零回归）');

  const routes = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/\/timeline-export[\s\S]{0,6500}deblack/.test(routes), '/timeline-export 必须接收 deblack 并转发给引擎子进程（导出真去黑边）');
  assert.ok(/const\s+deblack\s*=\s*qs\(['"]deblack['"]\)\s*===\s*['"]true['"]/.test(routes), 'routes 必须按精确值收 deblack（2026-09-12 ③：经 qs() 双路取参——查询串/体首行都认；true/1 才算开·脏值/缺省＝不去·零回归）');
  assert.ok(/deblack\s*\?\s*\{\s*deblack:\s*true\s*\}/.test(routes), 'routes 必须只在开了去黑边时才把 deblack:true 塞进引擎载荷（不开就不带·零回归）');

  const cli = readCliSrc();
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2800}deblack\s*=\s*bool\(\s*req\.get\(\s*['"]deblack['"]/.test(cli), 'cli 导出处理器必须从请求里解析 deblack 布尔');
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,3000}export_segments\([\s\S]{0,400}deblack\s*=\s*deblack/.test(cli), 'cli 必须把 deblack 传进 export_segments');

  const cut = readScreencutSrc();
  assert.ok(/def\s+export_segments\s*\([^)]*deblack/.test(cut), 'export_segments 必须接受 deblack 参数');
  assert.ok(/def\s+build_concat_filter\s*\([^)]*crop/.test(cut), 'build_concat_filter 必须接受 crop 参数（有黑边框则每段 setpts 后先裁·装画布之前）');
  assert.ok(/def\s+render_keep_segments\s*\([^)]*crop/.test(cut), 'render_keep_segments 必须接受 crop 参数（一路把黑边框传进拼接）');
  assert.ok(/def\s+_is_meaningful_crop\s*\(/.test(cut), 'screencut 必须有 _is_meaningful_crop（真有黑边可裁的唯一判定·一键去黑边&导出去黑边共用同一条红线·同一逻辑只留一处）');
  assert.ok(/def\s+detect_crop\s*\(/.test(cut) && /def\s+autocrop_video\s*\(/.test(cut), 'screencut 必须复用现成 detect_crop（cropdetect 探黑边）——导出去黑边别为它另起炉灶');
  // autocrop_video（一键去黑边）也必须走同一条红线 _is_meaningful_crop（同一逻辑只留一处·别两处判定漂移）
  assert.ok(/autocrop_video[\s\S]{0,1500}_is_meaningful_crop\s*\(/.test(cut), 'autocrop_video 必须复用 _is_meaningful_crop 判黑边（与导出去黑边同一条红线·绝不两处各判一套）');
  // 去黑边必须在装画布之前（先清源四周黑边、再装画布——画布装框会自行处理比例，黑边留到画布之后就白裁了）
  const cropInjectAt = cut.indexOf('crop_f = f",crop=');
  const canvasVfAt = cut.indexOf('parts.append(f"[vcat]{vf}[vout]")');
  assert.ok(cropInjectAt >= 0 && canvasVfAt >= 0 && cropInjectAt < canvasVfAt, '去黑边裁剪必须在装画布滤镜之前（crop 逐段注入·画布滤镜在 [vcat] 之后）');

  // 剪辑器：去黑边改成项目级整片开关（走 timeline.toggleAutoDeblack），不再点一下调 studioAutocrop 各自出文件
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*hasAutoDeblack[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 hasAutoDeblack（去黑边·项目级）');
  assert.ok(/import\s+\{[^}]*toggleAutoDeblack[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 toggleAutoDeblack（项目级开关·点亮就一直挂着）');
  assert.ok(/toggleDeblack/.test(ed) && /toggleAutoDeblack\(\s*project\.value/.test(ed), '「去黑边」必须挂成项目级开关 toggleDeblack→timeline.toggleAutoDeblack(project.value…)·经 commit 落项目（可撤销）——不再点一下出独立文件');
  assert.ok(/去黑边/.test(ed), '剪辑器里必须仍有「去黑边」按钮（改成开关·但用户看得见的入口还在）');
  assert.ok(/deblack:\s*autoDeblack\.value/.test(ed), '导出必须把去黑边开关 autoDeblack 交给 studioTimelineExport（真去黑边·不是只改按钮高亮的半截假功能）');
  // 诚实闸：改项目级开关后绝不再残留「点一下出一个文件」的老 studioAutocrop 调用 / doAutocrop 一次性处理器
  assert.ok(!/studioAutocrop\b/.test(ed), '去黑边改项目级开关后·剪辑器绝不再引用 studioAutocrop（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/doAutocrop\b/.test(ed), '去黑边改项目级开关后·剪辑器绝不再有 doAutocrop 一次性处理器');

  // 随工程存下重开不丢：autoDeblack 编进 params、解回 project（与 outputEffects 同一处·放 params 不新加顶层信封字段）
  const doc = fs.readFileSync(new URL('../../frontend/src/utils/studio-project-doc.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/autoDeblack\?:\s*boolean/.test(doc), 'StudioProjectParams 必须有 autoDeblack?（去黑边随工程存·放 params 袋）');
  assert.ok(/params\.autoDeblack\s*=\s*true/.test(doc), '编码：开了去黑边才写进 params.autoDeblack（没开不写·与旧工程 JSON 一字不差）');
  assert.ok(/params\.autoDeblack\s*===\s*true[\s\S]{0,80}project\.autoDeblack\s*=\s*true/.test(doc), '解码：把 params.autoDeblack 重建回 project.autoDeblack（重开工程不丢）');
});

test('录屏创作·变速＝主流剪辑式逐段非破坏效果全链接线：引擎逐段 setpts=PTS/rate + atempo 同步变声不变尖·字幕按输出时长重映射对齐·StudioEditor 改成挑一档挂片段（不再点一下各自出文件的半截假功能）', () => {
  // 用户定调：所有「快捷处理」都要「实时叠加、最后一起导出」。变速随之从「点一下各自出文件」改成主流剪辑式逐段效果：
  //   给时间线上选中的那一段挂 speed 层、点一档亮一档（再点当前档＝取回原速），导出时引擎逐段套 setpts/atempo 烧进成片。
  //   命门＝变速改变该段在成片里的**输出时长**（2× 快进 6 秒素材只占 3 秒），字幕重映射必须按输出时长推进/压缩片内偏移，否则其后字幕整体错位。
  //   改前必红：引擎 _seg_speed_rate、前端 clipSpeedRate/clipOutputDuration、以及剪辑器的挑档挂片段此刻还不存在。
  const cut = readScreencutSrc();
  assert.ok(/def\s+_seg_speed_rate\s*\(/.test(cut), '引擎必须有 _seg_speed_rate（从段效果链取变速倍率·非法/缺失/=1→1.0·夹到 [_SPEED_MIN,_SPEED_MAX]·与前端 clipSpeedRate 同一套规则）');
  assert.ok(/build_concat_filter[\s\S]{0,2200}rate\s*=\s*_seg_speed_rate\(\s*effects\s*\)/.test(cut), 'build_concat_filter 必须逐段取 _seg_speed_rate（每段各自的变速倍率）');
  assert.ok(/setpts=PTS-STARTPTS[\s\S]{0,400}setpts=PTS\/\{rate:\.6f\}/.test(cut), '变速必须在每段 setpts 归零之后紧接 setpts=PTS/rate（压/拉该段时间轴·2×快进/0.5×慢放）');
  assert.ok(/rate\s*!=\s*1\.0[\s\S]{0,200}_atempo_chain\(rate\)/.test(cut), '有变速时音频必须走 _atempo_chain(rate)（同步变速且保持音调·说话不变尖）·原速零回归');
  // 字幕淡入淡出等逐段效果必须落在「变速后」的段尾——传给 seg_effect_filters 的时长必须是输出时长 (e−s)/rate，不是原时长
  assert.ok(/seg_out_dur\s*=\s*\(\s*e\s*-\s*s\s*\)\s*\/\s*rate/.test(cut), '引擎必须按 (e−s)/rate 算该段输出时长 seg_out_dur（变速后的真实段长）');
  assert.ok(/seg_effect_filters\(\s*effects,\s*seg_dur\s*=\s*seg_out_dur\s*\)/.test(cut), 'seg_effect_filters 必须收变速后的输出时长 seg_out_dur（fade 才落在变速后的段尾·不会错位）');

  const tl = fs.readFileSync(new URL('../../frontend/src/utils/timeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+function\s+clipSpeedRate\s*\(/.test(tl), 'timeline 必须导出 clipSpeedRate（读片段变速倍率·与引擎 _seg_speed_rate 同一套夹取规则）');
  assert.ok(/export\s+function\s+clipOutputDuration\s*\(/.test(tl), 'timeline 必须导出 clipOutputDuration（片段在成片里的输出时长＝src/rate·与引擎 (e−s)/rate 对齐）');
  assert.ok(/export\s+const\s+SPEED_MIN\s*=\s*0\.25/.test(tl) && /export\s+const\s+SPEED_MAX\s*=\s*8/.test(tl), 'timeline 的 SPEED_MIN/SPEED_MAX 必须与引擎 _SPEED_MIN=0.25/_SPEED_MAX=8.0 一致（前端算的时长与引擎烧的对得上）');
  // 字幕重映射命门：推进量用输出时长、片内偏移按倍率压缩（不是原时长/原偏移）
  assert.ok(/offset\s*\+=\s*clipOutputDuration\(\s*v\s*\)/.test(tl), 'exportSubtitleCues 推进量必须用 clipOutputDuration(v)（输出时长·变速后其后字幕才不整体错位）');
  assert.ok(/const\s+rate\s*=\s*clipSpeedRate\(\s*v\s*\)[\s\S]{0,400}\(\s*s\s*-\s*vStart\s*\)\s*\/\s*rate[\s\S]{0,120}\(\s*e\s*-\s*vStart\s*\)\s*\/\s*rate/.test(tl), 'exportSubtitleCues 片内偏移必须按 /rate 压缩（快进后字幕也提前·慢放后也拉开·始终贴画面）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*clipSpeedRate[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 clipSpeedRate（判当前哪档变速高亮）');
  assert.ok(/import\s+\{[^}]*setClipEffect[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 setClipEffect（挑一档＝给片段挂/换 speed 层）');
  assert.ok(/const\s+selSpeedRate\s*=\s*computed[\s\S]{0,120}clipSpeedRate\(/.test(ed), '剪辑器必须有 selSpeedRate（选中段当前变速倍率·按它高亮那一档）');
  assert.ok(/function\s+pickSpeed\s*\(/.test(ed) && /setClipEffect\(\s*project\.value,\s*id,\s*'speed',\s*\{\s*rate\s*\}\s*\)/.test(ed), '「变速」必须挂成 pickSpeed→setClipEffect(project.value,id,\'speed\',{rate})·经 commit 落片段（可撤销）——不再点一下各自出独立文件');
  assert.ok(/clipSpeedRate\(\s*selVideoClip\.value\s*\)\s*===\s*rate[\s\S]{0,120}removeClipEffect\(\s*project\.value,\s*id,\s*'speed'\s*\)/.test(ed), '再点当前那一档＝取回原速：pickSpeed 必须在倍率相同时 removeClipEffect 摘掉 speed 层');
  assert.ok(/pickSpeed\(\s*sp\.f\s*\)/.test(ed) && /selSpeedRate\s*===\s*sp\.f/.test(ed), '变速按钮必须绑 pickSpeed(sp.f)·并按 selSpeedRate===sp.f 高亮当前档（挑档挂片段·不再 opBusy 出文件）');
  // 诚实闸：改逐段效果后绝不再残留「点一下出一个文件」的老 studioSpeed 调用 / doSpeed 一次性处理器
  assert.ok(!/studioSpeed\b/.test(ed), '变速改逐段效果后·剪辑器绝不再引用 studioSpeed（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/doSpeed\b/.test(ed), '变速改逐段效果后·剪辑器绝不再有 doSpeed 一次性处理器');
});

test('录屏创作·定格结尾＝主流剪辑式逐段非破坏效果全链接线：引擎逐段 tpad 克隆末帧多停 + apad 补等长静音·字幕按输出时长顺延·StudioEditor 改成挂片段开关（不再点一下各自出文件的半截假功能）', () => {
  // 用户定调：所有「快捷处理」都要「实时叠加、最后一起导出」。定格结尾随之从「点一下各自出文件」改成主流剪辑式逐段效果：
  //   给时间线上选中的那一段挂 freeze 层（点亮＝开·再点＝关），导出时引擎在该段画面链最尾套 tpad=clone 把末帧多停 hold 秒、音频补等长静音，烧进成片。
  //   命门＝定格延长该段在成片里的**输出时长**（6 秒素材挂 2 秒定格→占 8 秒），其后字幕必须整体顺延；定格尾是静止末帧·不背字幕。
  //   改前必红：引擎 _seg_freeze_hold、前端 clipFreezeHold、以及剪辑器的挂片段开关此刻还不存在。
  const cut = readScreencutSrc();
  assert.ok(/def\s+_seg_freeze_hold\s*\(/.test(cut), '引擎必须有 _seg_freeze_hold（从段效果链取定格秒数·缺/非法→默认 _FREEZE_HOLD_S·夹到 (0,_FREEZE_MAX_HOLD]·与前端 clipFreezeHold 同一套规则）');
  assert.ok(/build_concat_filter[\s\S]{0,2400}hold\s*=\s*_seg_freeze_hold\(\s*effects\s*\)/.test(cut), 'build_concat_filter 必须逐段取 _seg_freeze_hold（每段各自的定格秒数）');
  assert.ok(/hold\s*>\s*0[\s\S]{0,160}tpad=stop_mode=clone:stop_duration=\{hold:\.3f\}/.test(cut), '定格必须在该段画面链最尾追加 tpad=stop_mode=clone:stop_duration=hold（克隆末帧多停·不是黑场/静图）');
  assert.ok(/hold\s*>\s*0[\s\S]{0,160}apad=pad_dur=\{hold:\.3f\}/.test(cut), '有声音时定格尾必须 apad=pad_dur=hold 补等长静音（音画一样长·别让声音提前收）');
  assert.ok(/_FREEZE_HOLD_S\s*=\s*2\.0/.test(cut) && /_FREEZE_MAX_HOLD\s*=\s*60\.0/.test(cut), '引擎 _FREEZE_HOLD_S=2.0/_FREEZE_MAX_HOLD=60.0 必须与前端 FREEZE_DEFAULT_HOLD=2/FREEZE_MAX_HOLD=60 一致（前端算的时长与引擎烧的对得上）');

  const tl = fs.readFileSync(new URL('../../frontend/src/utils/timeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+function\s+clipFreezeHold\s*\(/.test(tl), 'timeline 必须导出 clipFreezeHold（读片段定格秒数·与引擎 _seg_freeze_hold 同一套夹取规则）');
  assert.ok(/export\s+const\s+FREEZE_DEFAULT_HOLD\s*=\s*2/.test(tl) && /export\s+const\s+FREEZE_MAX_HOLD\s*=\s*60/.test(tl), 'timeline 的 FREEZE_DEFAULT_HOLD/FREEZE_MAX_HOLD 必须与引擎 _FREEZE_HOLD_S=2.0/_FREEZE_MAX_HOLD=60.0 一致');
  // 输出时长命门：clipOutputDuration 必须把定格 hold 加进去（其后字幕才顺延）——且先变速后定格（src/rate + hold）
  assert.ok(/src\s*\/\s*clipSpeedRate\(\s*clip\s*\)[\s\S]{0,40}\+\s*clipFreezeHold\(\s*clip\s*\)/.test(tl), 'clipOutputDuration 必须先变速压缩（src/rate）再在最后加上 clipFreezeHold(clip)（定格延长排在末位·与引擎逐段先变速后 tpad hold 对齐；中间的 ×loops 由来回循环那条门禁管）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/toggleSelEffect\(\s*'freeze'\s*\)/.test(ed), "「定格结尾」必须挂成 toggleSelEffect('freeze')·经 commit 落片段（可撤销/重做）——不再点一下各自出独立文件");
  assert.ok(/:class="\{\s*on:\s*selHasEffect\(\s*'freeze'\s*\)\s*\}"/.test(ed), "定格结尾按钮必须按 selHasEffect('freeze') 高亮（挂着＝点亮·再点＝摘掉·所见即所得）");
  assert.ok(/定格结尾/.test(ed), '剪辑器里要有「定格结尾」按钮');
  // 诚实闸：改逐段效果后绝不再残留「点一下出一个文件」的老 studioFreeze 调用 / doFreeze 一次性处理器
  assert.ok(!/studioFreeze\b/.test(ed), '定格改逐段效果后·剪辑器绝不再引用 studioFreeze（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/doFreeze\b/.test(ed), '定格改逐段效果后·剪辑器绝不再有 doFreeze 一次性处理器');
});

test('录屏创作·来回循环＝主流剪辑式逐段非破坏效果全链接线：引擎逐段 split→reverse→concat 正放接倒放（画面翻倍·音频同法拼齐再 volume=0 静音）·字幕按输出时长顺延且只落正放前半段·StudioEditor 改成挂片段开关（不再点一下各自出文件的半截假功能）', () => {
  // 用户定调：所有「快捷处理」都要「实时叠加、最后一起导出」。来回循环随之从「点一下各自出文件」改成主流剪辑式逐段效果：
  //   给时间线上选中的那一段挂 boomerang 层（点亮＝开·再点＝关），导出时引擎把该段内容 split 两路→一路 reverse 倒放→concat 正放接倒放，音频同法 asplit→areverse→concat 拼成等长再 volume=0 抹静音，烧进成片。
  //   命门一＝来回循环把该段在成片里的**输出时长翻倍**（6 秒素材→占 12 秒），其后字幕必须整体顺延；命门二＝这段字幕只落正放的前半段 [0, 源长/rate)，倒放的后半段是鬼畜倒放·不背字幕。
  //   合成顺序固定 变速→来回循环→定格：先变速压缩内容，再 split/reverse/concat 翻倍，最后定格 tpad/apad 接在 concat 之后。改前必红：引擎 _seg_has_boomerang、前端 clipHasBoomerang、以及剪辑器的挂片段开关此刻还不存在。
  const cut = readScreencutSrc();
  assert.ok(/def\s+_seg_has_boomerang\s*\(/.test(cut), '引擎必须有 _seg_has_boomerang（从段效果链判是否挂了来回循环·挂了→输出翻倍·没挂→零回归·与前端 clipHasBoomerang 同一口径）');
  assert.ok(/build_concat_filter[\s\S]{0,2400}boom\s*=\s*_seg_has_boomerang\(\s*effects\s*\)/.test(cut), 'build_concat_filter 必须逐段取 _seg_has_boomerang（每段各自判是否来回循环）');
  // 画面：split 两路→一路 reverse 倒放→concat 正放接倒放（n=2·纯画面·输出≈2×内容长）
  assert.ok(/\[bmc\{i\}\]split\[bmf\{i\}\]\[bmb\{i\}\]/.test(cut), '来回循环画面必须 split 成正放/倒放两路（[bmc{i}]split[bmf{i}][bmb{i}]）');
  // ★S-02（2026-09-12）：倒放收口进 _boom_reverse_parts——≤30s 整段 reverse（零回归）、>30s 分块反转（内存只吃一块·长段也能来回）。
  //   旧形态「段链里直接写 [bmb{i}]reverse[bmr{i}]」已收进纯函数单源，钉的是收口与双路口径：
  assert.ok(/def\s+_boom_reverse_parts\s*\(/.test(cut), '倒放必须收口进 _boom_reverse_parts 单源（整段/分块双路·只此一处）');
  assert.ok(/dur\s*<=\s*_BOOM_WHOLE_MAX_S[\s\S]{0,200}reverse/.test(cut), '短段必须仍走整段 reverse（≤30s 零回归·倒放闸在 _BOOM_WHOLE_MAX_S）');
  assert.ok(/math\.ceil\(dur\s*\/\s*_BOOM_CHUNK_S\)/.test(cut), '长段必须按 _BOOM_CHUNK_S 切块（块数＝ceil(段长/块长)）');
  assert.ok(/range\(k\s*-\s*1,\s*-1,\s*-1\)/.test(cut), '长段必须按块**反序**拼接（c_{k-1}..c_0＝整段倒放·数学恒等）');
  assert.ok(/_boom_reverse_parts\(i,\s*f"\[bmb\{i\}\]",\s*f"\[bmr\{i\}\]",\s*seg_out_dur,\s*audio=False\)/.test(cut), '画面倒放必须走 _boom_reverse_parts（[bmb{i}]→[bmr{i}]·按段输出时长切块）');
  assert.ok(/\[bmf\{i\}\]\[bmr\{i\}\]concat=n=2:v=1:a=0/.test(cut), '来回循环画面必须 concat=n=2:v=1:a=0 把正放接倒放拼成一段（首尾天然衔接·无硬跳接）');
  // 音频：asplit→areverse→concat 拼成与画面等长的 2×，再 volume=0 抹静音（长度严丝合缝对齐画面·倒放声是鬼畜音故一律静音·与一键 -an 一致）
  assert.ok(/\[bmac\{i\}\]asplit\[bmaf\{i\}\]\[bmab\{i\}\]/.test(cut), '来回循环音频必须 asplit 成两路（与画面同法·保证音画等长·[bmac{i}]asplit[bmaf{i}][bmab{i}]）');
  assert.ok(/_boom_reverse_parts\(i,\s*f"\[bmab\{i\}\]",\s*f"\[bmar\{i\}\]",\s*seg_out_dur,\s*audio=True\)/.test(cut), '音频倒放必须走 _boom_reverse_parts（[bmab{i}]→[bmar{i}]·与画面同轴同块长·音画严丝合缝）');
  assert.ok(/\[bmaf\{i\}\]\[bmar\{i\}\]concat=n=2:v=0:a=1,volume=0/.test(cut), '来回循环音频必须 concat=n=2:v=0:a=1 拼成 2× 再 volume=0 抹静音（音画等长且这段静音·不错位、不留鬼畜倒放声）');
  // 来回循环叠定格：tpad/apad 必须接在 concat 之后（合成顺序 来回循环→定格·先翻倍再在最尾多停）
  assert.ok(/concat=n=2:v=1:a=0[\s\S]{0,200}tpad=stop_mode=clone:stop_duration=\{hold:\.3f\}/.test(cut), '来回循环叠定格时·画面 tpad 必须接在 concat 之后（先正放接倒放翻倍·再克隆末帧多停 hold 秒）');
  assert.ok(/concat=n=2:v=0:a=1,volume=0[\s\S]{0,200}apad=pad_dur=\{hold:\.3f\}/.test(cut), '来回循环叠定格时·音频 apad 必须接在 concat 之后补等长静音（音画一样长）');
  assert.ok(/_BOOMERANG_MAX_S\s*=\s*30\.0/.test(cut), '引擎 _BOOMERANG_MAX_S=30.0 必须与前端 BOOMERANG_MAX_S=30 一致（倒放要把整段解码帧缓存进内存·同口径按 30 秒上限只对短片开放）');

  const tl = fs.readFileSync(new URL('../../frontend/src/utils/timeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+function\s+clipHasBoomerang\s*\(/.test(tl), 'timeline 必须导出 clipHasBoomerang（读片段是否挂来回循环·与引擎 _seg_has_boomerang 同一口径）');
  // 输出时长命门：clipOutputDuration 必须让来回循环把时长翻倍（其后字幕才顺延）——且在变速之后、定格之前（(src/rate)×loops + hold）
  assert.ok(/loops\s*=\s*clipHasBoomerang\(\s*clip\s*\)\s*\?\s*2\s*:\s*1/.test(tl), 'clipOutputDuration 必须按 clipHasBoomerang 取 loops=2/1（挂来回循环→翻倍·没挂→1 零回归）');
  assert.ok(/\(\s*src\s*\/\s*clipSpeedRate\(\s*clip\s*\)\s*\)\s*\*\s*loops\s*\+\s*clipFreezeHold\(\s*clip\s*\)/.test(tl), 'clipOutputDuration 必须是 (src/rate)×loops + clipFreezeHold(clip)（先变速压缩·再来回循环翻倍·后定格延长·与引擎逐段 (e−s)/rate 的 2× ＋ tpad hold 对齐）');

  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/toggleSelEffect\(\s*'boomerang'\s*\)/.test(ed), "「来回循环」必须挂成 toggleSelEffect('boomerang')·经 commit 落片段（可撤销/重做）——不再点一下各自出独立文件");
  assert.ok(/:class="\{\s*on:\s*selHasEffect\(\s*'boomerang'\s*\)\s*\}"/.test(ed), "来回循环按钮必须按 selHasEffect('boomerang') 高亮（挂着＝点亮·再点＝摘掉·所见即所得）");
  assert.ok(/来回循环/.test(ed), '剪辑器里要有「来回循环」按钮');
  // 30 秒上限收口：太长的片段（且还没挂过）禁用按钮，不摆一个点了必失败/爆内存的键（诚实）；已挂过的永远允许摘掉
  assert.ok(/BOOMERANG_MAX_S\s*=\s*30\b/.test(ed), '来回循环上限必须是 30 秒（与引擎 _BOOMERANG_MAX_S 同口径）');
  assert.ok(/canBoomerangFx\s*=\s*computed/.test(ed), '必须有 canBoomerangFx 计算属性（按选中片段时长判是否 ≤30 秒·超了就禁用挂新的）');
  assert.ok(/:disabled="\(!canBoomerangFx \|\| !canTimeFx\) && !selHasEffect\('boomerang'\)"/.test(ed), '来回循环按钮必须同时受 canBoomerangFx（太长禁用）与 canTimeFx（只限底轨·画中画不支持）约束·已挂过的永远能摘掉');
  // 诚实闸：改逐段效果后绝不再残留「点一下出一个文件」的老 studioBoomerang 调用 / doBoomerang 一次性处理器 / 旧的整段 canBoomerang 门控与毫秒上限
  assert.ok(!/studioBoomerang\b/.test(ed), '来回循环改逐段效果后·剪辑器绝不再引用 studioBoomerang（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/\bdoBoomerang\b/.test(ed), "来回循环改逐段效果后·剪辑器绝不再有 doBoomerang 一次性处理器（改成 toggleSelEffect('boomerang') 挂片段）");
  assert.ok(!/canBoomerang\s*=\s*computed/.test(ed), '旧的整段 canBoomerang（按源录像时长门控一键出文件）必须删净·只留新的 canBoomerangFx（按选中片段时长门控挂片段）');
  assert.ok(!/BOOMERANG_MAX_MS/.test(ed), '旧的毫秒上限 BOOMERANG_MAX_MS 必须删净·只留新的秒制 BOOMERANG_MAX_S（同一口径只留一处）');
});

test('录屏创作·把录制结果页操作搬进剪辑器（E·第一批：衍生产物族）：转 MP4/GIF/压缩/概览图/封面图 五键进剪辑器·真调后端 API·产物可下载·如实标注作用于整段原录像', () => {
  // E 的红线：用户要「红框那些功能都移动到剪辑器页面」。第一批＝对整段原录像生成衍生产物的 5 个操作
  //   （转成 MP4 / 转成 GIF / 压缩变小 / 视频概览图 / 截取封面图），语义上就作用于源录像、不与时间线裁剪相关、无歧义。
  //   逻辑单一可信来源＝ api/studio.ts→后端→引擎（剪辑器只做薄 UI 壳，直接复用同一批 studioXxx，不重复造逻辑）。
  //   改前必红：此刻剪辑器只 import 了 studioTimelineExport，这批操作、状态、产物列表、诚实标注都还不存在。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 复用 api/studio.ts 同一批操作函数（不在剪辑器里另造 ffmpeg 逻辑）
  assert.ok(/import\s+\{[^}]*studioTranscode[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(ed), '剪辑器必须引入 studioTranscode（复用同一转 MP4 逻辑）');
  assert.ok(/import\s+\{[^}]*studioGif[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(ed), '剪辑器必须引入 studioGif');
  assert.ok(/import\s+\{[^}]*studioCompress[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(ed), '剪辑器必须引入 studioCompress');
  assert.ok(/import\s+\{[^}]*studioStoryboard[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(ed), '剪辑器必须引入 studioStoryboard');
  assert.ok(/import\s+\{[^}]*studioGrabFrame[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(ed), '剪辑器必须引入 studioGrabFrame');

  // 紧凑单态：一个 opBusy 串控在跑哪一项（不照抄结果页 22 项互斥 disable 那套），产物汇进一条 opResults
  assert.ok(/const\s+opBusy\s*=\s*ref/.test(ed), '必须有单一 opBusy 串（在跑哪一项·干净互斥，替代 22 项 busy 布尔）');
  assert.ok(/const\s+opResults\s*=\s*ref/.test(ed), '必须有 opResults 产物列表（每次产出一张可下载卡）');
  // 五键都真调到对应后端操作
  assert.ok(/studioTranscode\s*\(/.test(ed), '「转成 MP4」必须真调 studioTranscode');
  assert.ok(/studioGif\s*\(/.test(ed), '「转成 GIF」必须真调 studioGif');
  assert.ok(/studioCompress\s*\(/.test(ed), '「压缩变小」必须真调 studioCompress');
  assert.ok(/studioStoryboard\s*\(/.test(ed), '「视频概览图」必须真调 studioStoryboard');
  assert.ok(/studioGrabFrame\s*\([\s\S]{0,200}atSec/.test(ed), '「截取封面图」必须真调 studioGrabFrame 且按 atSec（取播放头对应的源时刻）');

  // 取源字节走内部 fetch(activeSrcUrl)→blob（组件自给自足·不惊动父组件；打开存档工程后源改指到存档记的那段，故读 activeSrcUrl 而非直接读 props.videoUrl）
  assert.ok(/fetch\(\s*activeSrcUrl\.value\s*\)/.test(ed), '快捷处理取源字节走 fetch(activeSrcUrl.value)（同源/blob: 皆可回读·打开工程后能对新源生效）');

  // 用户看得见的按钮与诚实标注：这批作用于「整段原录像」，与时间线「导出」的剪辑成片是两回事，绝不让用户误以为处理的是剪过的版本
  assert.ok(/转成 MP4/.test(ed), '剪辑器里要有「转成 MP4」按钮');
  assert.ok(/转成 GIF/.test(ed), '剪辑器里要有「转成 GIF」按钮');
  assert.ok(/压缩变小/.test(ed), '剪辑器里要有「压缩变小」按钮');
  assert.ok(/视频概览图/.test(ed), '剪辑器里要有「视频概览图」按钮');
  assert.ok(/截取封面图/.test(ed), '剪辑器里要有「截取封面图」按钮');
  assert.ok(/整段原录像/.test(ed), '必须如实标注这批快捷处理作用于「整段原录像」（区别于时间线导出的剪辑成片·不夸大、不误导）');

  // 产物真给可下载链接（不是假装产出）
  assert.ok(/:download=|download=/.test(ed) && /opResults/.test(ed), '产物卡必须给 download 下载链接（真产物·可下载/查看）');
});

test('录屏创作·声音处理组＝主流剪辑式可叠加实时效果（E·第三批·改版）：去掉声音/清理杂音/统一音量 挂到时间线选中片段、导出时一起烧进成片（不再各自出文件）；「提取音频」退役、改成主流剪辑式「音频分离」（声音拆到独立音频轨+源视频去声）', () => {
  // 用户定调：所有「快捷处理」按钮都要「实时在线编辑、最后一起导出」，不再各自直接导出成品——好把多个功能叠加起来最后一次性出片。
  //   故声音三效果（去掉声音 / 清理杂音 / 统一音量）从「点一下出一个文件」改成「挂到时间线选中片段上的可叠加效果」：
  //   走 timeline.toggleClipEffect 落到片段的 effects 链、预览即时体现、导出时引擎 seg_effect_filters 逐段烧进成片（引擎 + 后端白名单已能烧这三样）。
  //   用户 2026-07-17：把老的「提取音频→另出一个 MP3 文件」整条退役（前端按钮 + 后端 /audio + 引擎 studio-audio 全撤），改成主流剪辑式「音频分离」——
  //   声音拆到一条独立音频轨、源视频挂 mute 去声，纯时间线操作（复用同一条素材、不再抽任何文件），秒开·可撤销·随工程存下重开不丢。
  //   一键自动字幕形态特殊（在时间线上生成可编辑字幕轨），另一轮做，不在本条。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 声音三效果改走片段效果层（timeline 的 toggleClipEffect），不再各自出文件
  assert.ok(/import\s+\{[^}]*toggleClipEffect[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 toggleClipEffect（片段效果层·主流剪辑式非破坏叠加）');
  assert.ok(/toggleSelEffect\(\s*['"]mute['"]\s*\)/.test(ed), '「去掉声音」必须挂成片段效果 toggleSelEffect(mute)——不再出独立文件');
  assert.ok(/toggleSelEffect\(\s*['"]denoise['"]\s*\)/.test(ed), '「清理杂音」必须挂成片段效果 toggleSelEffect(denoise)');
  assert.ok(/toggleSelEffect\(\s*['"]loudnorm['"]\s*\)/.test(ed), '「统一音量」必须挂成片段效果 toggleSelEffect(loudnorm)');

  // 诚实闸：改叠加效果后绝不再残留「点一下出一个文件」的老 studioMute/Denoise/Loudnorm 调用（否则又退回被用户否掉的老行为）
  assert.ok(!/studioMute\b/.test(ed), '声音改叠加效果后·剪辑器绝不再引用 studioMute（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/studioDenoise\b/.test(ed), '剪辑器绝不再引用 studioDenoise（同上·改叠加效果后不再各自出文件）');
  assert.ok(!/studioLoudnorm\b/.test(ed), '剪辑器绝不再引用 studioLoudnorm（同上·改叠加效果后不再各自出文件）');

  // 效果层：属性栏「已挂效果」可逐层摘除（removeClipEffect），同一份 effects 挂 / 摘 / 读一处
  assert.ok(/removeClipEffect/.test(ed), '属性栏必须能摘掉某层效果（removeClipEffect）');
  assert.ok(/已挂效果/.test(ed), '属性栏必须列出「已挂效果」供逐层摘除（叠了什么一目了然）');

  // 导出把挂了效果的段升成三元 [s,e,effects]（引擎逐段套 seg_effect_filters 烧进）——无效果的段仍二元、向后兼容
  assert.ok(/s\.effects\s*&&\s*s\.effects\.length\s*\?\s*\[s\.start,\s*s\.end,\s*s\.effects\]/.test(ed), '导出必须把挂了效果的段升成三元 [s,e,effects]（引擎逐段烧·无效果段仍二元）');

  // 「音频分离」＝主流剪辑式纯时间线操作（用户 2026-07-17：提取音频改音频分离·音频独立音轨+源视频去声）：真调核心 detachClipAudio、不再抽 MP3 文件
  assert.ok(/import\s+\{[^}]*detachClipAudio[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 detachClipAudio（音频分离走纯时间线核心·复用同一条素材不另抽文件）');
  assert.ok(/detachClipAudio\s*\(/.test(ed), '「音频分离」必须真调 detachClipAudio（声音拆到独立音频轨+源片段去声）');
  assert.ok(!/studioExtractAudio\b/.test(ed), '音频分离改纯时间线后·剪辑器绝不再引用 studioExtractAudio（不再点一下抽出 MP3 文件·违背「改成主流剪辑式音频分离」）');
  assert.ok(!/runQuickOp\(\s*['"]extractAudio['"]/.test(ed), '音频分离不再走 runQuickOp(extractAudio…) 出文件（是纯时间线操作·秒开·可撤销·随工程存下）');

  // 用户看得见的四个按钮都在
  assert.ok(/音频分离/.test(ed), '剪辑器里要有「音频分离」按钮');
  assert.ok(/去掉声音/.test(ed), '剪辑器里要有「去掉声音」按钮');
  assert.ok(/清理杂音/.test(ed), '剪辑器里要有「清理杂音」按钮');
  assert.ok(/统一音量/.test(ed), '剪辑器里要有「统一音量」按钮');

  // 诚实：这段没声音时如实告知 / 按钮置灰（不夸大不误导）
  assert.ok(/没录到声音时会如实告知|没声音会如实告知|没声音时按钮自动置灰/.test(ed), '必须如实告知声音效果需要录像本身有声音（没声音时置灰 / 如实告知·不夸大不误导）');
});

test('录屏创作·主流剪辑式「音频分离」detachClipAudio（用户 2026-07-17：提取音频改音频分离·音频独立音轨+源视频去声）：声音拆到独立音频轨、源片段去声——纯时间线·复用同素材·幂等·纯不可变·连续分离不撞号；剪辑器工具条按钮与右键菜单都接上', async () => {
  // 用户 2026-07-17：把老的「提取音频→另出 MP3 文件」整条退役（前端 API + 后端 /audio + 引擎 studio-audio 全撤），改成主流剪辑软件右键那样的「音频分离」。
  //   纯时间线操作：新建一条音频片段引用**同一条视频素材**（同起点 / 同源内区间 inPoint / 同时长）落到空闲音频轨，同时给源视频片段挂 mute 去声。
  //   导出时引擎 [p:a] 抽那条素材的音、预览 <audio> 放它的声、activeClipMuted 把源画面静音——画面照播、声音从此单独可移动 / 裁剪 / 删除。不抽任何文件、可撤销、随工程存下重开不丢。
  //   这里钉死纯核心 detachClipAudio 的行为契约 + 剪辑器把它接到工具条按钮和右键菜单上。改前必红：timeline 尚无 detachClipAudio、或剪辑器没接上时本条必红。
  const T = await import('../../frontend/src/utils/timeline.js');
  const mk = () => {
    const r = T.addTrack(T.createProject(1280, 720), 'video');
    return T.addClip(r.project, r.trackId, { id: 'v1', materialId: 'rec-0', start: 3, duration: 8, inPoint: 1.5 });
  };

  // —— ① 正常分离：声音拆到独立音频轨（同素材·同起点·同源内区间·同时长），源片段去声 ——
  const p0 = mk();
  const r1 = T.detachClipAudio(p0, 'v1', true);
  assert.strictEqual(r1.audioClipId, 'v1-audio', '新音频片段 id ＝ `${源id}-audio`（与复制片段同一套去重法）');
  // 纯不可变：原项目分毫未变（撑撤销 / 重做的整份快照）
  assert.strictEqual(p0.tracks.length, 1, '纯函数：原项目仍只有那条视频轨（没被就地改出音频轨）');
  assert.strictEqual(T.hasClipEffect(p0.tracks[0].clips[0], 'mute'), false, '纯函数：原项目里的源片段没被就地去声');
  // 结果：新增一条独立音频轨、上面正是那条音频片段
  const audioTrack = r1.project.tracks.find((t) => t.kind === 'audio');
  assert.ok(audioTrack, '分离后必须有一条独立音频轨');
  assert.strictEqual(audioTrack.clips.length, 1, '音频轨上正好一条音频片段');
  const ac = audioTrack.clips[0];
  assert.strictEqual(ac.id, 'v1-audio', '音频片段 id 对上');
  assert.strictEqual(ac.materialId, 'rec-0', '复用同一条视频素材（不另抽 MP3·导出时引擎 [p:a] 抽它的音）');
  assert.strictEqual(ac.start, 3, '与源片段同起点');
  assert.strictEqual(ac.duration, 8, '与源片段同时长');
  assert.strictEqual(ac.inPoint, 1.5, '与源片段同一段源内区间（inPoint 对上）');
  // 源视频片段被挂上 mute（画面照播·声音改由音频轨发出）
  assert.strictEqual(T.hasClipEffect(r1.project.tracks[0].clips[0], 'mute'), true, '源视频片段被去声（挂 mute）');

  // —— ② 幂等：已去声（已分离过 / 手动静音过）再点＝原样返回·绝不拆出第二条叠成双倍音量 ——
  const r2 = T.detachClipAudio(r1.project, 'v1', true);
  assert.strictEqual(r2.audioClipId, '', '已去声再分离→空 id（没发生分离）');
  assert.strictEqual(r2.project, r1.project, '已去声再分离→原样返回同一份项目（幂等·不叠双倍音量）');

  // —— ③ 没声音（hasAudio=false）＝不拆（诚实：这段本就没声可分离）——
  const r3 = T.detachClipAudio(p0, 'v1', false);
  assert.strictEqual(r3.audioClipId, '', '没声音→不分离');
  assert.strictEqual(r3.project, p0, '没声音→原样返回');

  // —— ④ 找不到片段＝原样返回（防御）——
  const r4 = T.detachClipAudio(p0, 'nope', true);
  assert.strictEqual(r4.audioClipId, '', '找不到片段→空 id');
  assert.strictEqual(r4.project, p0, '找不到片段→原样返回');

  // —— ⑤ 连续分离不撞号：`${id}-audio` 已被占→自动退到 `-audio2` ——
  const at = T.addTrack(p0, 'audio');
  const occupied = T.addClip(at.project, at.trackId, { id: 'v1-audio', materialId: 'x', start: 100, duration: 1, inPoint: 0 });
  const r5 = T.detachClipAudio(occupied, 'v1', true);
  assert.strictEqual(r5.audioClipId, 'v1-audio2', '`${id}-audio` 已被占→退到 `-audio2`（连续分离绝不撞 id）');

  // —— ⑥ 剪辑器把 detachClipAudio 接到工具条按钮 + 右键菜单（单一可信来源·别在组件里另算一套）——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/function\s+detachSelectedAudio\s*\(\)/.test(ed), '剪辑器必须有 detachSelectedAudio（工具条按钮 + 右键菜单共用的分离入口）');
  assert.ok(/detachSelectedAudio[\s\S]{0,400}detachClipAudio\(/.test(ed), 'detachSelectedAudio 必须真调 detachClipAudio（拆声去声一处收口·别在组件里另算一套）');
  assert.ok(/const\s+canDetachAudio\s*=\s*computed/.test(ed), '必须有 canDetachAudio 计算属性（没选中视频 / 没声音 / 已去声时置灰）');
  assert.ok(/case\s+'detachAudio':/.test(ed), '右键菜单动作分发必须含 detachAudio 分支');
  assert.ok(/@click="clipMenuAct\('detachAudio'\)"[^\n]*><LineIcon name="music" \/>音频分离<\/button>/.test(ed), '右键菜单必须有带音符图标的「音频分离」一项，点了走 detachAudio');
});

test('录屏创作·画面处理组·锐化增清＝主流剪辑式可叠加实时效果（E·画面批·第一件）：挂到时间线选中片段、导出时逐段烧进成片（不再点一下各自出文件）', () => {
  // 用户定调：所有「快捷处理」按钮都要「实时在线编辑、最后一起导出」——声音三效果先落地，画面类从「锐化增清」起也一并改成可叠加。
  //   锐化是逐帧 unsharp（不改尺寸/时长），最适合逐段烧：走 timeline.toggleClipEffect 落到片段 effects 链，导出时引擎 seg_effect_filters 往该段视频链尾追加同一条 _SHARPEN_VF。
  //   画面效果与声音效果的差别：不看录像有没有声音（canVisualFx 只要选中一段视频就成）。用户 2026-07-16「所见即所得」后，锐化 / 淡入淡出这类画面效果**预览里即时可见**（previewSharpen→前景 <video> 套 #se-sharpen 卷积、previewFadeOpacity→黑遮罩渐变），导出时再由引擎 unsharp/fade 烧成最终像素；只有 denoise/loudnorm（音频滤镜）在浏览器里仍无法忠实预览、诚实边界不变。
  //   改前必红：此刻剪辑器还残留 studioSharpen 一次性调用 + doSharpen + 「锐化增清」走 runQuickOp('sharpen'…) 各自出文件。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 锐化改走片段效果层（toggleSelEffect('sharpen')·主流剪辑式非破坏叠加），不再各自出文件
  assert.ok(/toggleSelEffect\(\s*['"]sharpen['"]\s*\)/.test(ed), '「锐化增清」必须挂成片段效果 toggleSelEffect(sharpen)——不再点一下出独立文件');
  assert.ok(/selHasEffect\(\s*['"]sharpen['"]\s*\)/.test(ed), '「锐化增清」按钮必须按该段是否已挂 sharpen 高亮（selHasEffect(sharpen)）');

  // 画面效果专用可用性判定：只要选中一段视频（不看声音有无），与声音效果的 canSoundFx 分开
  assert.ok(/const\s+canVisualFx\s*=\s*computed\(/.test(ed), '必须有 canVisualFx（画面效果只需选中视频段·不看录像有无声音·与 canSoundFx 分开）');
  assert.ok(/:disabled="!canVisualFx"/.test(ed), '「锐化增清」按钮必须用 canVisualFx 置灰（没选中视频段才禁用·而非按 opBusy 一次性忙态）');

  // 诚实闸：改叠加效果后绝不再残留「点一下出一个文件」的老 studioSharpen 调用 / doSharpen 一次性处理器
  assert.ok(!/studioSharpen\b/.test(ed), '锐化改叠加效果后·剪辑器绝不再引用 studioSharpen（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/function\s+doSharpen\s*\(/.test(ed), '锐化改叠加效果后·剪辑器绝不再有一次性 doSharpen 处理器（不再走 runQuickOp 各自出文件）');
  assert.ok(!/runQuickOp\(\s*['"]sharpen['"]/.test(ed), '「锐化增清」绝不再走 runQuickOp 一次性出片（改挂片段效果·导出时才烧）');

  // 用户看得见的按钮还在（在「增强美化」组内·只是行为从一次性改成可叠加）
  assert.ok(/锐化增清/.test(ed), '剪辑器里要有「锐化增清」按钮');
  // 所见即所得（用户 2026-07-16）：锐化不再只靠「已挂效果」标示——预览里即时可见（SVG 卷积核近似），导出时引擎 unsharp 烧成最终像素。
  assert.ok(/const\s+previewSharpen\s*=\s*computed/.test(ed), '锐化必须能在中间预览里实时看到（previewSharpen 计算属性驱动·所见即所得）');
  assert.ok(/url\(#se-sharpen\)/.test(ed), '预览前景 <video> 必须在挂了锐化时套上 #se-sharpen 的 SVG 卷积滤镜（预览里即时呈现锐化方向）');
  assert.ok(/预览里<b>即时可见/.test(ed), '增强美化说明须如实告诉用户淡入淡出 / 锐化在预览里即时可见（不再说「画面滤镜无法预览、导出才生效」）');
});

test('录屏创作·预览「所见即所得」：淡入淡出 / 进度条 / 美化衬底 / 锐化都在中间预览里实时画出来（用户 2026-07-16：挂了什么、长什么样，播放时一眼看到，不靠脑补）', () => {
  // 用户定调：所有快捷处理 / 已挂效果 / 编辑都要能在中间预览播放时实时看到，否则用户不知道生效没、生效后啥样。
  //   Phase 1 先把能忠实近似的四类画面效果画进预览：淡入淡出（黑遮罩按时刻算不透明度）、进度条（底部品牌蓝填充）、
  //   美化衬底（深蓝紫垫底 + 画面等比缩进）、锐化（SVG 卷积核近似）。真正像素级处理仍在导出时由引擎逐段套 ffmpeg 一次性烧。
  //   忠实红线：预览颜色 / 缩进 / 厚度都对齐引擎常量——美化衬底 0x1E1B2E、进度条 0x4F7CFF on black@0.38、缩进约 0.88（短边 6% 边距）。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 1) 驱动预览的计算属性都在（读当前播放头处片段挂了啥 + 整片输出效果）
  assert.ok(/const\s+activeFxClip\s*=\s*computed/.test(ed), '必须有 activeFxClip（取当前播放头所在的视频片段·读它挂了哪些效果）');
  assert.ok(/const\s+previewFadeOpacity\s*=\s*computed/.test(ed), '必须有 previewFadeOpacity（淡入淡出遮罩不透明度）');
  assert.ok(/const\s+previewProgress\s*=\s*computed/.test(ed), '必须有 previewProgress（进度条填充比例）');
  assert.ok(/const\s+previewBeautify\s*=\s*computed/.test(ed), '必须有 previewBeautify（是否呈现美化衬底）');
  assert.ok(/const\s+previewSharpen\s*=\s*computed/.test(ed), '必须有 previewSharpen（是否套锐化）');

  // 2) 忠实近似：淡窗 clamp(0.1..0.6, 片段时长/3)——与引擎 _FADE window 同口径（短片自动缩短、绝不叠成整段黑）
  const fadeFn = (ed.match(/const previewFadeOpacity[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(/hasClipEffect\(\s*c\s*,\s*['"]fade['"]\s*\)/.test(fadeFn), 'previewFadeOpacity 必须看该段挂没挂 fade');
  assert.ok(/Math\.max\(\s*0\.1\s*,\s*Math\.min\(\s*0\.6\s*,\s*c\.duration\s*\/\s*3/.test(fadeFn), '淡窗必须 clamp(0.1..0.6, 时长/3)——与引擎口径一致');

  // 3) 进度条：整片勾了按整条进度、否则回退到当前段内进度
  const progFn = (ed.match(/const previewProgress[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(/hasOutputEffect\(\s*project\.value\s*,\s*['"]progress['"]\s*\)/.test(progFn), 'previewProgress 必须先看整片输出层是否挂了进度条');
  assert.ok(/hasClipEffect\(\s*c\s*,\s*['"]progress['"]\s*\)/.test(progFn), 'previewProgress 必须回退到当前片段是否挂了进度条');

  // 4) 美化：整片勾了或当前段挂了都呈现
  const beautyFn = (ed.match(/const previewBeautify[\s\S]*?;/) || [''])[0];
  assert.ok(/hasOutputEffect\([^)]*['"]beautify['"]/.test(beautyFn) && /hasClipEffect\([^)]*['"]beautify['"]/.test(beautyFn), 'previewBeautify 必须整片输出层或当前片段任一挂了 beautify 都呈现');

  // 5) 模板里四层叠层 + 锐化 SVG 卷积核都在，且都绑对了数据
  assert.ok(/class="se-fx-beautify-bg"/.test(ed), '预览里必须有美化衬底垫底层 se-fx-beautify-bg');
  assert.ok(/class="se-fx-fade"/.test(ed) && /:style="\{ opacity: previewFadeOpacity/.test(ed), '预览里必须有淡入淡出黑遮罩 se-fx-fade·不透明度绑 previewFadeOpacity');
  assert.ok(/class="se-fx-progress"/.test(ed) && /class="se-fx-progress-bar"/.test(ed) && /width: \(previewProgress \* 100\)/.test(ed), '预览里必须有进度条 se-fx-progress / se-fx-progress-bar·宽度绑 previewProgress');
  assert.ok(/id="se-sharpen"/.test(ed) && /feConvolveMatrix/.test(ed), '预览里必须有 #se-sharpen 的 SVG 卷积核定义（锐化近似）');
  assert.ok(/url\(#se-sharpen\)/.test(ed), 'previewVideoStyle 必须在 previewSharpen 时给前景 <video> 套上 url(#se-sharpen)');

  // 6) 忠实红线：颜色 / 底轨透明度 / 缩进都对齐引擎常量（所见＝所导出，绝不糊弄）
  assert.ok(/\.se-fx-beautify-bg\s*\{[^}]*#1E1B2E/i.test(ed), '美化衬底必须用引擎同色 #1E1B2E（_BEAUTIFY_BG=0x1E1B2E）');
  assert.ok(/\.se-fx-progress-bar\s*\{[^}]*#4F7CFF/i.test(ed), '进度条必须用引擎同色 #4F7CFF（0x4F7CFF）');
  assert.ok(/\.se-fx-progress\s*\{[^}]*rgba\(0, 0, 0, 0\.38\)/.test(ed), '进度条底轨必须半透明黑 black@0.38（与引擎口径一致）');
  assert.ok(/scale\(0\.88\)/.test(ed), '美化衬底把画面等比缩进约 0.88（引擎边距≈短边 6%）');

  // 7) 叠层不吃鼠标（点画面仍能播放/暂停）+ 字幕永远压在最上（与引擎「字幕最后烧」一致）
  assert.ok(/\.se-fx-fade\s*\{[^}]*pointer-events:\s*none/.test(ed), '淡入淡出遮罩不能吃鼠标（否则点画面播放/暂停失灵）');
  assert.ok(/\.se-fx-progress\s*\{[^}]*pointer-events:\s*none/.test(ed), '进度条不能吃鼠标');
  assert.ok(/\.se-fx-beautify-bg\s*\{[^}]*pointer-events:\s*none/.test(ed), '美化衬底不能吃鼠标');
  const subCss = (ed.match(/\.se-subtitle\s*\{[^}]*\}/) || [''])[0];
  assert.ok(/z-index:\s*2/.test(subCss), '字幕层 z-index 必须是 2（压在所有效果叠层 z-index 1 / 美化衬底 z-index 0 之上·同引擎字幕最后烧在最上层）');
});

test('录屏创作·进度条/总时长按「实际编辑后（导出）的时长」算·不再钉在初始素材原始时长上（用户 2026-07-17：剪短 / 删片段后进度条要按剪好的实际长度填满、和导出成片对齐）', () => {
  // 病根：timelineTotal 原是 Math.max(activeSrcDur, totalDuration)——用户把素材剪短 / 删片段后 totalDuration 缩短了，
  //   但 activeSrcDur（初始那段原录像的原始时长）不变，Math.max 就把总长钉在原录像上：预览进度条永远填不满、
  //   总时长 / 跳片尾 / 标尺都停在原长度，和真正导出的成片（引擎按拼好的实际长度画进度条）对不上（半截假的所见即所得）。
  // 根治：timelineTotal 以 totalDuration（所有轨道从头到尾最远片段末端＝导出真实长度）为准，只有整条时间线空了（totalDuration=0）
  //   才退回活动源时长兜底防标尺塌 0；sourceDurationSec 复用同一个 timelineTotal（单一可信来源·别两处各算再漂移出这个 bug）。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  const ttl = (ed.match(/const timelineTotal = computed[^\n]*/) || [''])[0];
  assert.ok(ttl, '必须有 timelineTotal 计算属性');
  assert.ok(/totalDuration\(project\.value\)/.test(ttl), 'timelineTotal 必须以 totalDuration(project.value)＝编辑后的实际末端为准');
  assert.ok(!/Math\.max\(\s*activeSrcDur\.value\s*,\s*totalDuration/.test(ttl), 'timelineTotal 绝不能再用 Math.max(activeSrcDur, totalDuration) 把总长钉在初始素材原始时长上（剪短后进度条会填不满·和导出对不上）');
  assert.ok(/t > 0 \? t :/.test(ttl), 'timelineTotal 必须「有片段就用编辑后时长·整条空了才退活动源时长」（totalDuration>0 才是权威·否则兜底）');
  const sds = (ed.match(/function sourceDurationSec\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/return timelineTotal\.value/.test(sds), 'sourceDurationSec 必须复用 timelineTotal（单一可信来源·同一口径·别各写一份 totalDuration/activeSrcDur）');
});

test('录屏创作·预览「所见即所得」·变速：播放头扫到挂了变速的片段，预览就即时按该倍率快 / 慢放（用户 2026-07-16：不看进度条脑补，播放时一眼看到这段是加速还是慢放）', () => {
  // 变速是唯一「不用改坐标模型」就能忠实预览的时间类效果：片段在时间线上占用的是**源时长** footprint，
  //   把前景 <video> 的 playbackRate 设成「手动预览倍速 × 本段变速倍率」，素材与播放头都以该倍率扫过这段 footprint，
  //   用「footprint ÷ 倍率」的墙上时间放完＝这段导出成片的真实时长（与引擎逐段 setpts 对齐），故只调 playbackRate、映射一行不改。
  //   （定格结尾 / 来回循环会在 footprint 之外再加输出时长，时间线装不下，需另做坐标建模——诚实留到后续，不在此列。）
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 1) 预览实际倍速 = 手动预览倍速 × 当前播放头所在片段的变速倍率（没挂变速则 ×1）
  assert.ok(/const\s+previewPlaybackRate\s*=\s*computed/.test(ed), '必须有 previewPlaybackRate（预览实际倍速）');
  const rateFn = (ed.match(/const previewPlaybackRate[\s\S]*?;/) || [''])[0];
  assert.ok(/previewRate\.value\s*\*/.test(rateFn), 'previewPlaybackRate 必须以手动预览倍速 previewRate 为基');
  assert.ok(/clipSpeedRate\(\s*activeFxClip\.value\s*\)/.test(rateFn), 'previewPlaybackRate 必须乘上当前片段 clipSpeedRate（挂了变速就快 / 慢放·所见即所得）');

  // 2) 该倍速要实时贴到前景 <video>：播放头切到不同变速片段 / 手动改倍速，预览立刻跟上
  assert.ok(/watch\(\s*previewPlaybackRate\s*,[\s\S]*?playbackRate\s*=\s*r/.test(ed), '必须 watch(previewPlaybackRate) 把实际倍速实时写回前景 <video>.playbackRate');

  // 3) 起播 / 循环切档也用「实际倍速」，不能只回退到手动 previewRate（否则变速片段起播那一下不生效）
  //    起播倍速现落在 beginPlaybackAtPlayhead（togglePlay 跳好播放头后统一交它定夺底轨 / 尾段）——倍速在这里补
  const togFn = (ed.match(/function togglePlay\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/beginPlaybackAtPlayhead\(\)/.test(togFn), 'togglePlay 起播必须交 beginPlaybackAtPlayhead 定夺（底轨有画面就播 <video>·只剩配乐 / 画中画就进尾段时钟）');
  const beginFn = (ed.match(/function beginPlaybackAtPlayhead\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/playbackRate\s*=\s*previewPlaybackRate\.value/.test(beginFn), 'beginPlaybackAtPlayhead 起播时必须把 playbackRate 设为 previewPlaybackRate（含本段变速）·不能只用 previewRate');
  const cycFn = (ed.match(/function cycleRate\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/playbackRate\s*=\s*previewPlaybackRate\.value/.test(cycFn), 'cycleRate 切档后必须按 previewPlaybackRate 生效（连带本段变速）');

  // 4) 用户看得到处必须写清「预览即时变速」——所见即所得，别让用户以为只是标个记号
  assert.ok(/中间预览播放到这段就即时变快 \/ 变慢（所见即所得）/.test(ed), '「画面变换」说明必须写清变速在中间预览里即时变快 / 变慢（所见即所得）');
});

test('录屏创作·预览「所见即所得」·定格结尾 / 来回循环：这两样是时间类效果（改时长/放法·不改画面），播到该处即时打出「会怎样」的角标·倒放不在浏览器里假装回放（用户 2026-07-16：挂了什么、播放时一眼看到，且绝不糊弄）', () => {
  // 变速能忠实预览（footprint 装得下·只改 playbackRate）；定格结尾（尾帧多停 N 秒）、来回循环（正放接倒放·翻倍）会在 footprint 之外再加输出时长，
  //   时间线里没有那段时间可放，倒放在浏览器里逐帧倒 seek 又会卡顿失帧——故忠实做法＝播到该处即时打出角标如实告知「导出会怎样」，绝不假装停顿/假装倒放糊弄。
  //   命门：①提示秒数/是否来回都读**导出同一处**纯函数（clipFreezeHold / clipHasBoomerang·绝不各算各的）；②来回段预览随导出一起静音（所见即所得）；③用户看得到处写清「如实提示·不假装」。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 1) 两个驱动预览的计算属性都在
  assert.ok(/const\s+previewFreezeHold\s*=\s*computed/.test(ed), '必须有 previewFreezeHold（定格结尾片尾提示的多停秒数·0＝此刻不提示）');
  assert.ok(/const\s+previewBoomerang\s*=\s*computed/.test(ed), '必须有 previewBoomerang（当前片段是否挂了来回循环）');

  // 2) 单一可信来源：提示读的是导出逐段烧的**同一处**纯函数，绝不前端另算一套（口径漂移＝预览骗人）
  const freezeFn = (ed.match(/const previewFreezeHold[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(/clipFreezeHold\(\s*c\s*\)/.test(freezeFn), 'previewFreezeHold 必须用 clipFreezeHold 取定格秒数（与导出逐段烧同一处口径）');
  assert.ok(/c\.duration\s*-\s*win/.test(freezeFn), 'previewFreezeHold 必须只在片尾窗口内提示（local >= 段时长 − win·正播到结尾时自然浮现）');
  const boomFn = (ed.match(/const previewBoomerang[\s\S]*?;/) || [''])[0];
  assert.ok(/clipHasBoomerang\(\s*activeFxClip\.value\s*\)/.test(boomFn), 'previewBoomerang 必须用 clipHasBoomerang 判断（与导出逐段烧同一处口径）');
  assert.ok(/clipFreezeHold/.test(ed) && /clipHasBoomerang/.test(ed) && /from '\.\.\/utils\/timeline'/.test(ed), '必须从 timeline 引入 clipFreezeHold / clipHasBoomerang（复用导出同一套纯函数）');

  // 3) 模板里两个角标都在，且绑对了数据：容器在「有来回或有定格」时才显，定格角标显 fmtHold(秒数)
  assert.ok(/v-if="previewBoomerang \|\| previewFreezeHold > 0"/.test(ed), '预览必须有时间类效果角标容器 se-fx-timehints·仅在挂了来回/定格时显');
  assert.ok(/class="se-fx-timehint"/.test(ed), '预览里必须有时间类效果角标 se-fx-timehint');
  assert.ok(/v-if="previewFreezeHold > 0"[\s\S]{0,80}尾帧多停[\s\S]{0,40}fmtHold\(previewFreezeHold\)[\s\S]{0,20}秒/.test(ed), '定格角标必须显「尾帧多停 N 秒」·N 走 fmtHold(previewFreezeHold)·如实报停多久');
  assert.ok(/v-if="previewBoomerang"[\s\S]{0,80}正放接倒放/.test(ed), '来回角标必须显「正放接倒放」·如实告知导出会怎样');

  // 4) 来回段预览随导出一起静音（导出时来回段自动静音·倒放是鬼畜音）——所见即所得
  const muteFn = (ed.match(/const activeClipMuted\s*=\s*computed[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(/clipHasBoomerang\(\s*hit\.clip\s*\)/.test(muteFn), 'activeClipMuted 必须把来回循环段也算作静音（预览随导出一起哑·所见即所得）');

  // 5) 诚实红线：用户看得到处（按钮提示）必须写清「如实提示·不假装停顿/不假装倒放」，别让用户以为预览真放了那段时间
  assert.ok(/预览如实提示、不假装停顿/.test(ed), '定格结尾按钮提示必须写清预览是如实标注、不假装停顿（诚实边界）');
  assert.ok(/如实提示、不假装倒放/.test(ed), '来回循环按钮提示必须写清预览是如实标注、不假装倒放（诚实边界）');

  // 6) 角标有样式（真画得出来·不是绑了空类名）
  assert.ok(/\.se-fx-timehint\s*\{/.test(ed), '必须有 .se-fx-timehint 角标样式（真渲染得出来）');
});

test('录屏创作·多轨地基·素材库纯核 findMaterialById/resolveMaterialUrl/addMaterialToList：片段靠 materialId 真正解析到素材（不再是写死的一条·多轨叠放的第一块地基）', async () => {
  // 用户第 4 件（多轨/画中画）的地基：现在每个片段的 materialId 都能落到素材库里的一条真素材上取地址；
  //   单素材/老工程时 materialId 指向主素材、解析退回 fallback（activeSrcUrl）即得原地址——零回归；源丢了则返回空串、上层诚实提示，绝不硬凑假地址。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { findMaterialById, resolveMaterialUrl, addMaterialToList } = T as any;

  const list = [
    { id: 'rec-0', name: '本次录像', kind: 'video', url: '/api/media/rec.webm', width: 1280, height: 720, durationSec: 27, hasAudio: true },
    { id: 'mat-1', name: '片头.mp4', kind: 'video', url: 'blob:xyz', width: 1920, height: 1080 },
    { id: 'gone', name: '源已丢', kind: 'video' }, // 没 url（老工程没随存源）
  ];

  // findMaterialById：命中/未命中
  assert.strictEqual(findMaterialById(list, 'mat-1').name, '片头.mp4', '按 id 找到素材');
  assert.strictEqual(findMaterialById(list, '不存在'), null, '找不到→null（绝不抛）');

  // resolveMaterialUrl：查到且有 url 用它；查不到退 fallback；查到但没 url 退 fallback；都没有→空串
  assert.strictEqual(resolveMaterialUrl(list, 'rec-0', 'FB'), '/api/media/rec.webm', '查到有 url→用素材自己的地址');
  assert.strictEqual(resolveMaterialUrl(list, 'mat-1', 'FB'), 'blob:xyz', 'blob 地址一样解析得出（运行期可播）');
  assert.strictEqual(resolveMaterialUrl(list, '缺席', 'FB'), 'FB', '查不到→退回 fallback（老工程/单素材 materialId 指主素材·零回归）');
  assert.strictEqual(resolveMaterialUrl(list, 'gone', 'FB'), 'FB', '查到但该素材没 url→退回 fallback');
  assert.strictEqual(resolveMaterialUrl(list, 'gone', ''), '', '既无 url 又无 fallback→空串（上层如实提示源缺失·绝不硬凑假地址）');

  // addMaterialToList：纯追加·不改原数组（撑「导入素材」进整份快照可撤销）
  const grown = addMaterialToList(list, { id: 'mat-2', name: '新素材', kind: 'video', url: '/api/media/x.mp4' });
  assert.strictEqual(grown.length, 4, '追加后长度 +1');
  assert.strictEqual(grown[3].id, 'mat-2', '新素材接在末尾');
  assert.strictEqual(list.length, 3, '原数组纹丝不动（纯函数·不 mutate）');
});

test('录屏创作·多轨地基·素材面板照素材库显示 + 预览按 materialId 解析地址（剪辑器接线·不再写死一条素材）', () => {
  // 命门：①素材面板从 v-for 素材库出，不再是写死的单卡；②预览 <video> 的地址走 previewMaterialUrl（据播放头「底轨」片段的 materialId 经素材库解析·底轨 <video> 只显底轨画面）；
  //   ③主素材「本次录像」由几个源 ref 派生（单一可信来源·绝不双存）；④源丢了给占位而非空白假装有画面。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 素材库：主素材派生 computed + 追加素材 ref
  assert.ok(/const\s+materials\s*=\s*computed<Material\[\]>/.test(ed), '必须有 materials 素材库（computed·主素材派生+追加素材）');
  assert.ok(/const\s+addedMaterials\s*=\s*ref<Material\[\]>/.test(ed), '必须有 addedMaterials（用户后续导入的额外素材·从这里起有内容）');
  const matsFn = (ed.match(/const materials = computed<Material\[\]>[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(/id:\s*'rec-0'/.test(matsFn) && /name:\s*'本次录像'/.test(matsFn), '主素材必须是 rec-0「本次录像」');
  assert.ok(/url:\s*activeSrcUrl\.value/.test(matsFn) && /width:\s*srcDims\.value\.w/.test(matsFn), '主素材的地址/尺寸由源 ref 派生（单一可信来源·绝不双存）');

  // 从 timeline 引入 resolveMaterialUrl + Material 类型
  assert.ok(/resolveMaterialUrl/.test(ed) && /type Material/.test(ed) && /from '\.\.\/utils\/timeline'/.test(ed), '必须从 timeline 引入 resolveMaterialUrl 与 Material 类型（复用同一套纯核）');

  // 预览地址走素材库解析（据顶层片段 materialId）
  assert.ok(/const\s+previewMaterialUrl\s*=\s*computed/.test(ed), '必须有 previewMaterialUrl（预览该显示哪条素材的地址）');
  const pmu = (ed.match(/const previewMaterialUrl = computed[\s\S]*?\n\}\);/) || [''])[0];
  assert.ok(/baseVideoFrameAt\(project\.value,\s*playhead\.value\)/.test(pmu), 'previewMaterialUrl 必须据播放头「底轨」活跃片段取素材（baseVideoFrameAt·底轨 <video> 只显底轨画面·绝不把配乐/画中画素材塞进来·配乐比视频长时预览也不早停）');
  assert.ok(/resolveMaterialUrl\(materials\.value,\s*id,\s*activeSrcUrl\.value\)/.test(pmu), 'previewMaterialUrl 必须经素材库解析·退回 activeSrcUrl（单素材零回归）');
  assert.ok(/:ref="ctx\.previewEl"/.test(ed) && /ref="previewNext"/.test(ed), '底轨预览必须是 A/B 双播放器（previewEl + previewNext·跨分割点预换班不卡顿·用户 2026-07-20）');
  assert.ok(/function primeNextBoundary\(/.test(ed) && /function swapToPrimed\(/.test(ed), '必须有预换班两函数：primeNextBoundary（备机预 seek 下一段）+ swapToPrimed（段尾直接换班·不再临时 seek）');
  assert.ok(/curVideo\(\)/.test(ed), '底轨画面读写必须经 curVideo()（A/B 轮换后的正班元素）');

  // 素材面板：照素材库 v-for·源丢了给占位
  assert.ok(/v-for="m in materials"/.test(ed), '素材面板必须 v-for 素材库（不再写死单卡·多素材时自然一条条列出）');
  assert.ok(/:class="\{ on: selectedMaterialId === m\.id \}"/.test(ed), '卡片选中态按 selectedMaterialId 对应（选中片段引用哪条素材就高亮哪条）');
  assert.ok(/@click="selectMaterial\(m\.id\)"/.test(ed), '点卡片走 selectMaterial（选中引用它的片段）');
  assert.ok(/v-else\s+class="se-material-noimg"/.test(ed), '素材没 url（源丢了）时给占位图标·不空白假装有画面（诚实）');
  assert.ok(/\.se-material-noimg\s*\{/.test(ed), '必须有 .se-material-noimg 占位样式');
});

test('录屏创作·画面处理组·首尾淡入淡出＝主流剪辑式可叠加实时效果（E·画面批·第二件）：挂到时间线选中片段、导出时按该段时长烧进片头淡入/片尾淡出（不再点一下各自出文件）', () => {
  // 用户定调：画面类快捷处理也一并改成可叠加——锐化落地后，「首尾淡入淡出」是第二件。
  //   淡入淡出不改尺寸、只在段首/段尾各加一小段黑场渐变，最适合逐段烧：走 timeline.toggleClipEffect 落到片段 effects 链，
  //   导出时引擎 seg_effect_filters 按「该段实际时长」算出淡场长度（短片自动缩短、绝不叠成整段全黑），往该段画面链尾追加 fade、有声音再往声音链尾追加 afade。
  //   单段时间线时，逐段淡入淡出＝老「整段首尾淡入淡出」同款效果；多段时则升级成段间过黑转场，只多不少。
  //   改前必红：此刻剪辑器还残留 studioFade 一次性调用 + doFade + 「首尾淡入淡出」走 runQuickOp('fade'…) 各自出文件。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 淡入淡出改走片段效果层（toggleSelEffect('fade')·主流剪辑式非破坏叠加），不再各自出文件
  assert.ok(/toggleSelEffect\(\s*['"]fade['"]\s*\)/.test(ed), '「首尾淡入淡出」必须挂成片段效果 toggleSelEffect(fade)——不再点一下出独立文件');
  assert.ok(/selHasEffect\(\s*['"]fade['"]\s*\)/.test(ed), '「首尾淡入淡出」按钮必须按该段是否已挂 fade 高亮（selHasEffect(fade)）');

  // 与锐化共用画面效果专用可用性判定：只要选中一段视频（不看声音有无）
  assert.ok(/:disabled="!canVisualFx"/.test(ed), '「首尾淡入淡出」按钮必须用 canVisualFx 置灰（没选中视频段才禁用·而非按 opBusy 一次性忙态）');

  // 诚实闸：改叠加效果后绝不再残留「点一下出一个文件」的老 studioFade 调用 / doFade 一次性处理器
  assert.ok(!/studioFade\b/.test(ed), '淡入淡出改叠加效果后·剪辑器绝不再引用 studioFade（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/function\s+doFade\s*\(/.test(ed), '淡入淡出改叠加效果后·剪辑器绝不再有一次性 doFade 处理器（不再走 runQuickOp 各自出文件）');
  assert.ok(!/runQuickOp\(\s*['"]fade['"]/.test(ed), '「首尾淡入淡出」绝不再走 runQuickOp 一次性出片（改挂片段效果·导出时才烧）');

  // 用户看得见的按钮还在（在「增强美化」组内·只是行为从一次性改成可叠加）
  assert.ok(/首尾淡入淡出/.test(ed), '剪辑器里要有「首尾淡入淡出」按钮');
});

test('录屏创作·增强美化组·加进度条/美化衬底＝主流剪辑式可叠加「整片输出效果」（项目级·导出时对整条成片套一遍）：不再点一下各自出文件', () => {
  // 用户定调：所有「快捷处理」都要「实时叠加、最后一起导出」。加进度条/美化衬底与逐段效果不同——它们作用于「整条剪好的成片」（项目级），
  //   故做成项目级开关 project.outputEffects（点亮就一直挂着），导出时在拼好整段成片后、烧字幕前对整片整体套一遍（复用引擎 make_progress_video/make_beautify_video·固定先衬底后进度条·字幕永远压最上层）。
  //   与逐段片段效果（toggleSelEffect）的关键差别：整片效果不挂在某个选中片段上、也不需要选中任何片段，故用 toggleOutEffect（走 timeline.toggleOutputEffect）而非 toggleSelEffect。
  //   改前必红：此刻剪辑器还残留 studioProgress/studioBeautify 一次性调用 + doProgress/doBeautify 各自出文件。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 从 timeline 引入整片输出效果的纯核（项目级·主流剪辑式非破坏叠加·同一逻辑只留一处）
  assert.ok(/import\s+\{[^}]*hasOutputEffect[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 hasOutputEffect（整片输出效果·项目级）');
  assert.ok(/import\s+\{[^}]*toggleOutputEffect[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 toggleOutputEffect（项目级开关·点亮就一直挂着）');
  assert.ok(/import\s+\{[^}]*outputEffectList[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 outputEffectList（导出时把已挂整片效果交给后端）');

  // 两个按钮改走整片输出效果开关（toggleOutEffect→timeline.toggleOutputEffect），按是否已挂高亮（hasOutEffect）
  assert.ok(/toggleOutEffect\(\s*['"]progress['"]\s*\)/.test(ed), '「加进度条」必须挂成整片输出效果 toggleOutEffect(progress)——不再点一下出独立文件');
  assert.ok(/toggleOutEffect\(\s*['"]beautify['"]\s*\)/.test(ed), '「美化衬底」必须挂成整片输出效果 toggleOutEffect(beautify)');
  assert.ok(/hasOutEffect\(\s*['"]progress['"]\s*\)/.test(ed), '「加进度条」按钮必须按项目是否已挂 progress 高亮（hasOutEffect(progress)）');
  assert.ok(/hasOutEffect\(\s*['"]beautify['"]\s*\)/.test(ed), '「美化衬底」按钮必须按项目是否已挂 beautify 高亮（hasOutEffect(beautify)）');

  // toggleOutEffect / hasOutEffect 桥真的走 timeline 项目级纯核（不在剪辑器里另造一套）
  assert.ok(/function\s+toggleOutEffect\s*\([\s\S]{0,120}toggleOutputEffect\(\s*project\.value/.test(ed), 'toggleOutEffect 必须走 timeline.toggleOutputEffect(project.value…)·经 commit 落项目（可撤销）');
  assert.ok(/function\s+hasOutEffect\s*\([\s\S]{0,120}hasOutputEffect\(\s*project\.value/.test(ed), 'hasOutEffect 必须查 timeline.hasOutputEffect(project.value…)');

  // 诚实闸：改整片输出效果后绝不再残留「点一下出一个文件」的老 studioProgress/studioBeautify 调用 / doProgress/doBeautify 一次性处理器
  assert.ok(!/studioProgress\b/.test(ed), '加进度条改整片输出效果后·剪辑器绝不再引用 studioProgress（否则又退回「点一下直接出成品」的老行为·违背「最后一起导出」）');
  assert.ok(!/studioBeautify\b/.test(ed), '美化衬底改整片输出效果后·剪辑器绝不再引用 studioBeautify（同上）');
  assert.ok(!/function\s+doProgress\s*\(/.test(ed), '绝不再有一次性 doProgress 处理器（改项目级开关·导出时才套）');
  assert.ok(!/function\s+doBeautify\s*\(/.test(ed), '绝不再有一次性 doBeautify 处理器（同上）');

  // 导出必须把已挂的整片输出效果交给导出（真按开关套进成片·不是只改预览）
  //   单/多素材两条导出路都共用同一份 outputEffects（在 runExport 里 hoist 成一个 const·单一真相源），导出时才一次性生效。
  assert.ok(/runExport[\s\S]{0,2800}const\s+outputEffects\s*=\s*outputEffectList\(\s*project\.value\s*\)/.test(ed), '导出前必须把整片输出效果 hoist 成 const outputEffects = outputEffectList(project.value)（单/多素材两条路共用一份·单一真相源）');
  assert.ok(/studioTimelineExport\(blobs\[0\][\s\S]{0,1000}\boutputEffects,/.test(ed), '单素材导出必须把 outputEffects 交给 studioTimelineExport（真按整片开关套·导出时一次性生效）');
  assert.ok(/studioTimelineExportMulti\(blobs[\s\S]{0,1000}\boutputEffects,/.test(ed), '多素材导出必须把 outputEffects 交给 studioTimelineExportMulti（多素材拼接同样按整片开关套·预览与成片一致）');

  // 用户看得见的两个按钮还在（在「增强美化」组内·只是行为从一次性改成可叠加整片效果）
  assert.ok(/加进度条/.test(ed), '剪辑器里要有「加进度条」按钮');
  assert.ok(/美化衬底/.test(ed), '剪辑器里要有「美化衬底」按钮');
});

test('录屏创作·把录制结果页最后一件操作搬进剪辑器（E·收尾批·智能剪辑）：自动剪掉停顿进剪辑器·cut=false 如实告知「已经很紧凑·无需剪辑」不产假成片——补齐后剪辑器才是结果页完整超集', () => {
  // autocut（自动剪掉停顿/去废片）是结果页最后一件还没搬进剪辑器的操作：识别整段原录像里「静音且静止」的废片剪掉、拼成更紧凑的成片。
  //   形态特殊、不走统一 runQuickOp（像一键自动字幕那样单独一个处理器）：
  //     cut=true  → 产一段剪好的成片进 opResults（video 类·附「剪掉几处停顿·共几秒·从多长缩到多长」的人话报告）；
  //     cut=false → 没有明显停顿废片，如实告知「已经很紧凑·无需自动剪辑」，绝不产原样没剪的假成片（走 autocutNote 诚实区·同一键自动字幕的 no_timing 软回退一个路子）。
  //   搬进这一件后，剪辑器就覆盖了结果页全部一键操作（提取音频/去掉声音/变速/去黑边/转竖屏/自动字幕等早已在位），真正成为结果页的完整超集——才谈得上干净退役结果页。
  //   改前必红：此刻剪辑器还没 import studioAutocut、没有 doAutocut、没有「自动剪掉停顿」按钮与 autocutNote 诚实区。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 复用 api/studio.ts 同一条 studioAutocut（不在剪辑器里另造一套剪辑逻辑）+ 报告类型
  assert.ok(/import\s+\{[^}]*studioAutocut[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(ed), '剪辑器必须引入 studioAutocut（复用结果页同一条自动剪辑后端）');
  assert.ok(/StudioAutocutReport/.test(ed), '剪辑器必须引入 StudioAutocutReport 类型（把剪辑报告说成人话时用）');

  // 专用处理器 doAutocut（不塞进统一 runQuickOp·因为有 cut=false 的诚实无产物分支）
  assert.ok(/function\s+doAutocut\s*\(/.test(ed), '剪辑器必须有 doAutocut 处理器（autocut 形态特殊·像 doAutoSubtitle 那样单独一个）');
  assert.ok(/studioAutocut\s*\(/.test(ed), '「自动剪掉停顿」必须真调 studioAutocut');

  // 用户看得见的按钮 + 共用同一 opBusy 单态（干净互斥·不新造第二套状态机）
  assert.ok(/自动剪掉停顿/.test(ed), '剪辑器里要有「自动剪掉停顿」按钮');
  assert.ok(/@click="doAutocut"/.test(ed), '按钮必须接上 doAutocut 处理器');
  assert.ok(/opBusy\s*===\s*'autocut'/.test(ed), '剪辑中状态仍走同一 opBusy 串态（与其余快捷处理共用单态·干净互斥）');

  // cut=true：凭 r.cut && r.url 收下剪好的成片、压进 opResults（与其余快捷处理产物同一条展示线）
  assert.ok(/r\.cut\s*&&\s*r\.url/.test(ed), 'cut=true 分支必须凭 r.cut && r.url 收下剪好的成片（有真产物才展示）');
  assert.ok(/opResults\.value\.unshift/.test(ed), '剪好的成片必须压进 opResults 顶部（与其余快捷处理产物同一条展示线）');

  // cut=false：诚实无产物回退——绝不产原样没剪的假成片
  assert.ok(/autocutNote/.test(ed), '必须有 autocutNote 状态承接「没有明显停顿」的诚实说明');
  assert.ok(/v-if="autocutNote"/.test(ed), '模板必须有 cut=false 诚实提示区（v-if="autocutNote"·说明为何没产成片）');
  assert.ok(/没有明显的停顿|已经很紧凑|无需自动剪辑/.test(ed), 'cut=false 必须如实告知「已经很紧凑·无需自动剪辑」（不产假成片·不夸大）');

  // 产品语言的剪辑报告：剪掉几处停顿（让用户一眼看懂剪了啥）
  assert.ok(/剪掉/.test(ed) && /停顿/.test(ed), '成片说明必须把剪辑报告说成人话（剪掉几处停顿·共几秒）');
});

test('录屏创作·「竖屏」改成中间预览实时切换（用户 2026-07-17）：转竖屏→竖屏·从「一键另出文件」改成画布级实时预览可编辑·按钮挪到预览右下角·撤销/重做能回退·导出按竖屏出片（不再在剪辑器里调 studioVertical）', () => {
  // 用户 2026-07-17：画面变换里的「转竖屏」点一下就在中间预览实时看到竖版、能继续在线剪辑，而不是直接另导出一段竖屏文件；
  //   并改名「竖屏」、按钮挪到中间预览的右下角。做法＝复用剪辑器已有的画布系统：「竖屏」＝把画布切成 9:16 竖版 + 模糊铺满
  //   （setCanvas(portrait,'blur')·画面居中、上下用自身模糊铺底填满），再点切回横版（保留当前装框方式）。走 commit＝可撤销/重做、
  //   随工程存下、导出真按这块画布出片——与左侧属性面板改画布同一套「单一可信来源」，不再另造一条一键出文件的 studioVertical 支路。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 「竖屏」按钮：挪到中间预览底部工具条右下角（se-tp-vertical·紧挨分辨率读数），点它切换、不是另出文件
  assert.ok(/class="se-tp se-tp-vertical"/.test(ed), '「竖屏」按钮必须在预览工具条里（se-tp-vertical·右下角紧挨分辨率）');
  assert.ok(/@click="toggleVertical"/.test(ed), '「竖屏」按钮必须点它就实时切换 toggleVertical（不弹另出文件那套）');
  assert.ok(/>竖屏<\/button>/.test(ed), '按钮文案必须是「竖屏」（不再叫「转竖屏」）');
  assert.ok(/margin-left:\s*auto/.test(ed), '「竖屏」按钮必须靠 margin-left:auto 顶到工具条最右（预览右下角）');

  // toggleVertical＝画布级实时切换：竖版走 setCanvas(portrait,'blur')·横版走 setCanvas(landscape,当前 fit)·都过 commit（可撤销/重做·随工程存）
  const tv = ed.match(/function toggleVertical\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(tv, '必须有 toggleVertical 函数');
  const tvSrc = tv ? tv[0] : '';
  assert.ok(/canvasPresetSize\('portrait'/.test(tvSrc), '竖屏必须按素材真实尺寸算 9:16 竖版画布 canvasPresetSize(portrait)');
  assert.ok(/canvasPresetSize\('landscape'/.test(tvSrc), '再点竖屏必须切回横版 canvasPresetSize(landscape)');
  assert.ok(/setCanvas\(/.test(tvSrc) && /'blur'/.test(tvSrc), '竖屏必须 setCanvas 到「模糊铺满」（画面居中·上下用自身模糊铺底填满）');
  assert.ok(/commit\(setCanvas/.test(tvSrc), '竖屏切换必须走 commit＝可撤销/重做、随工程存下，导出真按这块画布出片');

  // 高亮「已开」＝从项目画布派生（撤销/重做后自然回退），不另存一份易走样的状态
  assert.ok(/const verticalOn\s*=\s*computed[^\n]*activeCanvasKind\.value === 'portrait'/.test(ed), 'verticalOn 必须从当前画布方向派生（画布＝竖版才算竖屏已开），撤销/重做后高亮自然回退');
  assert.ok(/:aria-pressed="verticalOn"/.test(ed) && /\.se-transport \.se-tp\[aria-pressed=true\]/.test(ed), '「竖屏」按钮必须按 verticalOn 高亮「已开」（2026-12-13 起用 aria-pressed 表达按下态·高亮样式在 .se-transport .se-tp[aria-pressed=true]）');

  // 已彻底退出剪辑器里那条「一键另出竖屏文件」的老支路：不再 import / 调 studioVertical，也没有 doVertical
  assert.ok(!/studioVertical/.test(ed), '剪辑器不能再引入 / 调用 studioVertical（竖屏已改画布级实时切换·不另出文件）');
  assert.ok(!/function doVertical/.test(ed), '剪辑器不能再留 doVertical（老的一键另出文件已退役）');
  assert.ok(!/转竖屏/.test(ed), '界面不能再出现「转竖屏」字样（已统一改名「竖屏」）');

  // 同族其它按钮不受影响：变速（主流剪辑式逐段效果）、去黑边（整片输出效果）仍在
  assert.ok(/SPEED_PRESETS/.test(ed), '变速倍率预设 SPEED_PRESETS 仍在（点一档挂一档·挑档挂片段）');
  assert.ok(/变速/.test(ed), '剪辑器里要有「变速」入口');
  assert.ok(/去黑边/.test(ed), '剪辑器里要有「去黑边」按钮');
});

test('录屏创作·预览右上角「全屏预览播放」按钮（用户 2026-07-17）：点它把整块预览（画面＋画中画＋字幕＋效果）用原生全屏铺满屏幕、按画布比例居中不变形，再点/Esc 退出·退出剪辑器不留全屏', () => {
  // 用户 2026-07-17：中间预览右上角加一个全屏预览播放按钮。做法＝对整块预览区（se-preview·含底部播放控制条）请求浏览器原生全屏，
  //   全屏里画面按画布宽高比 --se-ar 用 min(100vw,100vh×ar)/min(100vh,100vw÷ar) 居中铺满、绝不拉伸变形；按钮 @click.stop 免连带把画面暂停/播放。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 按钮在预览画面（se-stage）右上角、@click.stop 只管全屏不连带 togglePlay
  // 2026-12-13 起全屏按钮并入预览底部控制条（原先浮在画面右上角，小画布下会挡住画面），不再绝对定位叠在画面上。
  assert.ok(/class="se-tp se-fs-btn"/.test(ed), '预览控制条里必须有全屏按钮 se-fs-btn');
  assert.ok(/class="se-tp se-fs-btn"\s*\n\s*@click="toggleFullscreen"/.test(ed), '全屏按钮必须调 toggleFullscreen');
  assert.ok(!/\.se-fs-btn\s*\{[^}]*position:\s*absolute/.test(ed), '全屏按钮不得再绝对定位叠在画面上（会挡住小画布）');

  // 进全屏的目标＝整块预览区（含控制条）：section 挂 ref，toggleFullscreen 对它 requestFullscreen / 已在全屏则 exitFullscreen
  assert.ok(/<section :ref="ctx\.previewSectionEl" class="se-preview">/.test(ed), '进全屏的容器＝整块预览区 se-preview（挂 previewSectionEl·全屏里控制条也在）');
  const fn = ed.match(/function toggleFullscreen\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fn, '必须有 toggleFullscreen 函数');
  const fnSrc = fn ? fn[0] : '';
  assert.ok(/previewSectionEl\.value/.test(fnSrc), 'toggleFullscreen 必须对整块预览区 previewSectionEl 操作');
  assert.ok(/requestFullscreen/.test(fnSrc) && /exitFullscreen/.test(fnSrc), 'toggleFullscreen 必须：未全屏→requestFullscreen、已全屏→exitFullscreen');
  assert.ok(/document\.fullscreenElement/.test(fnSrc), '必须按 document.fullscreenElement 判断当前是否已全屏');

  // 全屏态样式：画面按画布比例居中铺满、绝不拉伸变形；控制条照旧可操控。
  // 2026-12-13 起舞台尺寸改由「预览区容器高（cqh）减去控制条占位」按画布比例反推宽度（aspect-ratio 定高）；
  // 全屏时控制条留在画面下方（不再浮在画面上遮画面），字幕槽全屏隐藏。
  assert.ok(/aspectRatio:\s*`\$\{w\} \/ \$\{h\}`/.test(ed) && /'--se-ar':\s*String\(w \/ h\)/.test(ed),
    'stageStyle 必须把画布宽高比写成 aspectRatio（舞台按比例定高）与 --se-ar 数值（按比例反推舞台宽度）——不变形');
  assert.ok(/\.se-stage\s*\{[\s\S]{0,200}?width:\s*min\(100%,\s*calc\(\(100cqh - var\(--controls\) - var\(--readout, 0px\)\) \* var\(--se-ar\)\)\)/.test(ed),
    '舞台宽必须 min(可用宽, (可用高−控制条占位)×ar)——按画布比例、不变形、不压住控制条');
  assert.ok(/\.se-preview:not\(:fullscreen\)\s+\.se-stage:has\(\+ \.se-caption-slot\)\s*\{\s*--readout:\s*30px;\s*\}/.test(ed)
    && /\.se-preview:fullscreen\s+\.se-stage\s*\{/.test(ed) && /\.se-preview:fullscreen\s+\.se-caption-slot\s*\{\s*display:\s*none/.test(ed),
    '全屏时舞台有专属规则、字幕槽隐藏且不占位（画面吃满可用高度）');
  assert.ok(!/\.se-preview:fullscreen\s+\.se-transport\s*\{[^}]*position:\s*absolute/.test(ed),
    '全屏时控制条留在画面下方不遮挡画面（2026-12-13 起不再浮在画面上·照旧可操控）');

  // 全屏态跟随（含用户按 Esc 退出）同步按钮图标；退出剪辑器时若还在全屏要收掉，别把整页留在全屏
  assert.ok(/const isFullscreen\s*=\s*ref\(false\)/.test(ed), '必须有 isFullscreen 状态（按钮据此换进入/退出图标）');
  assert.ok(/addEventListener\('fullscreenchange',\s*onFullscreenChange\)/.test(ed), '必须监听 fullscreenchange 同步全屏态（Esc/系统退出也跟手）');
  assert.ok(/onBeforeUnmount[\s\S]*?removeEventListener\('fullscreenchange'/.test(ed), '卸载时必须摘掉 fullscreenchange 监听（免泄漏）');
  assert.ok(/onBeforeUnmount[\s\S]*?document\.fullscreenElement[\s\S]*?exitFullscreen/.test(ed), '退出剪辑器时若仍在全屏必须 exitFullscreen（别把整页留在全屏）');
});

test('录屏创作·字幕字号按预览横竖版自适应（用户 2026-07-17）：预览字幕基准字号＝舞台渲染高÷22（与导出烧字幕 sh/22 同口径·所见即所得），竖版舞台更高字更大、横版更矮字更小·三处加字幕(添加一段/批量/一键自动)共用同一渲染故一处修全覆盖', async () => {
  // 用户 2026-07-17：字幕排版要按预览的横竖版自适应。病根＝预览字幕原来写死 16/20/28px，不随画面大小/横竖版变，竖版字幕显得过小、还和导出（引擎按画面高 sh/22 定字号）对不上。
  //   根治＝预览字幕基准字号改成「舞台实际渲染高÷22」（ResizeObserver 实时量·与引擎烧字幕同一 /22 口径），size 档再乘 0.8/1.0/1.4——横竖版切换字幕大小自动跟着画面变、且所见即所得。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { subtitleBaseFontPx, SUBTITLE_FONT_HEIGHT_DIVISOR } = T as any;

  // —— 纯函数 subtitleBaseFontPx：舞台高÷22、给 12px 可读下限、脏值/未量出(≤0)返回 0（调用方退缺省）——
  assert.strictEqual(SUBTITLE_FONT_HEIGHT_DIVISOR, 22, '字幕基准字号除数必须是 22（与引擎 burn_subtitles 的 sh/22 同一口径·单一可信来源）');
  assert.strictEqual(subtitleBaseFontPx(1920), 1920 / 22, '竖版舞台高 1920 → 基准字号 1920/22（≈87px·大）');
  assert.strictEqual(subtitleBaseFontPx(1080), 1080 / 22, '横版舞台高 1080 → 基准字号 1080/22（≈49px·小）');
  assert.ok(subtitleBaseFontPx(1920) > subtitleBaseFontPx(1080), '同一预览区里竖版舞台更高→字幕基准字号必须比横版更大（这正是「按横竖版自适应」）');
  assert.strictEqual(subtitleBaseFontPx(200), 12, '舞台很小（200/22≈9px）时必须给 12px 可读下限，绝不糊成一团');
  assert.strictEqual(subtitleBaseFontPx(0), 0, '舞台还没量出高(0)→返回 0，调用方退回缺省字号（绝不算 0 把字幕缩没）');
  assert.strictEqual(subtitleBaseFontPx(NaN), 0, '脏值(NaN)→返回 0（绝不抛/绝不算出 NaN）');
  assert.strictEqual(subtitleBaseFontPx(-100), 0, '负高→返回 0（安全退缺省）');

  // —— 引擎侧同口径：burn_subtitles 字号仍按画面高 sh/22（前端预览 /22 与它一致才是所见即所得·改一处两边同步）——
  const cut = readScreencutSrc();
  assert.ok(/font_size\s*=\s*max\(\s*16\s*,\s*round\(\s*sh\s*\/\s*22\s*\)/.test(cut), '引擎烧字幕字号必须仍是 max(16, round(sh/22))——前端预览基准 /22 与它同口径，绝不各定各的');

  // —— 前端接线：引入纯函数 + ResizeObserver 实时量舞台高 + stageStyle 把基准字号写成 --se-sub-unit + 字号类用它 ——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*subtitleBaseFontPx[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 subtitleBaseFontPx（字幕基准字号纯函数·单一可信来源）');
  assert.ok(/const stagePxH\s*=\s*ref\(0\)/.test(ed), '必须有 stagePxH 状态（预览舞台实际渲染高·ResizeObserver 实时更新）');
  assert.ok(/new ResizeObserver\(/.test(ed) && /\.observe\(\s*el\s*\)/.test(ed), '必须用 ResizeObserver 实时量舞台高（横竖版切换/窗口缩放/进退全屏都跟着自适应）');
  assert.ok(/stagePxH\.value\s*=/.test(ed), 'ResizeObserver 必须把量到的高写进 stagePxH（驱动字幕字号）');
  assert.ok(/'--se-sub-unit':\s*\(unit[\s\S]{0,40}\)\.toFixed\(2\)\s*\+\s*'px'/.test(ed) || /'--se-sub-unit':/.test(ed), 'stageStyle 必须把字幕基准字号写成 CSS 变量 --se-sub-unit（供预览字幕按它取字号）');
  assert.ok(/subtitleBaseFontPx\(stagePxH\.value\)/.test(ed), '字幕基准字号必须由 subtitleBaseFontPx(舞台高) 算出（与引擎 sh/22 同口径）');
  assert.ok(/onBeforeUnmount[\s\S]*?stageResizeObs[\s\S]*?disconnect/.test(ed), '卸载时必须 disconnect 舞台尺寸监听（免泄漏）');

  // —— 预览字幕字号：不再写死 px、也不再用逐档 CSS 类（用户 2026-07-18 字幕可拖四角缩放·逐档类没法表达自由 scale），
  //    改由**有效字号** subtitleEffectivePct(st)/100 × --se-sub-unit 内联算——横竖版自适应（乘 --se-sub-unit）与自由缩放（scale）统一同一口径·单一可信来源 ——
  assert.ok(/import\s+\{[^}]*subtitleEffectivePct[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 subtitleEffectivePct（预览逐句字号单一来源·档位 60/80/100/140 与自由 scale 统一换算）');
  assert.ok(/fontSize:\s*`calc\(var\(--se-sub-unit[^`]*\*\s*\$\{pct\}/.test(ed), '预览字幕字号必须内联＝calc(var(--se-sub-unit) × 有效字号倍率)（随横竖版/画面大小自适应·拖四角缩放同一口径·不写死 px）');
  assert.ok(/subtitleEffectivePct\([^)]*\)\s*\/\s*100/.test(ed), '有效字号倍率必须由 subtitleEffectivePct(...)/100 算（档位 60/80/100/140 或自由 scale·单一可信来源）');
  assert.ok(!/\.se-sub-s-(xsmall|small|normal|large)\s*\{/.test(ed), '预览不再有逐档字号 CSS 类 se-sub-s-*（已改内联·避免 CSS 与纯函数两套字号口径·同一逻辑只留一处）');
  // 四档倍率的单一可信来源＝timeline.SUBTITLE_SIZE_SCALE（0.6/0.8/1.0/1.4·与引擎 studio.SUBTITLE_SIZE_PCT 同比例）：预览/切分/烧录都读它，绝不各写一份
  const tl = fs.readFileSync(new URL('../../frontend/src/utils/timeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/SUBTITLE_SIZE_SCALE[\s\S]{0,160}xsmall:\s*0\.6[\s\S]{0,80}small:\s*0\.8[\s\S]{0,80}normal:\s*1[\s\S]{0,80}large:\s*1\.4/.test(tl), '四档字号倍率单一可信来源＝timeline.SUBTITLE_SIZE_SCALE（xsmall0.6/small0.8/normal1.0/large1.4·预览与导出同比例·不写死 px）');
});

test('录屏创作·竖版字幕默认离底边留 24%（用户 2026-07-18「默认离最下方至少留七分之一」→ 2026-07-21「竖版字幕的位置再往上挪一点」「再往上挪4%」「再往上挪2%」）：底/顶槽位竖直安全区竖版 24%·横版方形仍 6%（预览 --se-sub-vmargin 与导出 screencut._subtitle_vmargin_px 同口径·所见即所得）', async () => {
  // 用户 2026-07-18：竖版（手机 9:16）字幕默认离最下方至少留七分之一——竖屏上下缘常被系统 UI 压住；2026-07-21「再往上挪一点」→ 18% → 同日「再往上挪4%」→ 22% →「再往上挪2%」→ 24%。
  //   根治＝底/顶槽位字幕竖直安全区改成「竖版 24%、横版方形仍 6%」，预览（CSS 变量 --se-sub-vmargin）与导出（引擎 _subtitle_vmargin_px 竖版 round(h*0.24)）同一口径·所见即所得；被拖成自由位置的字幕走精确坐标不吃这个边距（尊重手动摆放）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const { subtitleVMarginPct, SUBTITLE_PORTRAIT_VMARGIN_PCT, SUBTITLE_LANDSCAPE_VMARGIN_PCT } = T as any;

  // —— 纯函数 subtitleVMarginPct：竖版(高>宽)→24%、横版/方形→6%、脏值→退 6% ——
  assert.strictEqual(SUBTITLE_PORTRAIT_VMARGIN_PCT, 24, '竖版字幕竖直安全区常量必须＝24（画面高 24%·2026-07-21 三连上调「再往上挪」）');
  assert.strictEqual(SUBTITLE_LANDSCAPE_VMARGIN_PCT, 6, '横版/方形字幕竖直安全区常量必须＝6（历史值·零回归·不动横版）');
  assert.strictEqual(subtitleVMarginPct(1080, 1920), 24, '竖版 9:16（1080×1920·高>宽）→ 24% 留足手机上下缘系统 UI 安全区');
  assert.strictEqual(subtitleVMarginPct(720, 1280), 24, '任意竖版（720×1280·高>宽）→ 24%');
  assert.strictEqual(subtitleVMarginPct(1920, 1080), 6, '横版 16:9（1920×1080·宽>高）→ 仍 6%（不动横版·零回归）');
  assert.strictEqual(subtitleVMarginPct(1080, 1080), 6, '方形 1:1（宽==高·非竖版）→ 6%');
  assert.ok(subtitleVMarginPct(1080, 1920) > subtitleVMarginPct(1920, 1080), '竖版安全区必须比横版大（这正是「竖版多留 24%」）');
  assert.strictEqual(subtitleVMarginPct(0, 0), 6, '脏尺寸(0×0)→退横版 6%（绝不因脏数据把竖版字幕顶到屏幕外）');
  assert.strictEqual(subtitleVMarginPct(NaN, 1920), 6, '脏宽(NaN)→退 6%（绝不抛/绝不算 NaN）');
  assert.strictEqual(subtitleVMarginPct(1080, -5), 6, '负高→退 6%（安全退横版）');

  // —— 引擎侧同口径：screencut._subtitle_vmargin_px 竖版 round(h*0.24)、横版/方形 round(h/18)，两条烧字幕管道都走它（同一逻辑只留一处）——
  const cut = readScreencutSrc();
  assert.ok(/def\s+_subtitle_vmargin_px\s*\(/.test(cut), '引擎必须有字幕竖直安全区单一来源 _subtitle_vmargin_px（前端预览与它同口径·改一处两边同步）');
  assert.ok(/h\s*>\s*w[\s\S]{0,160}round\(\s*h\s*\*\s*0\.24\s*\)/.test(cut), '引擎竖版（高>宽）字幕竖直安全区必须＝round(h*0.24)（与前端 24 同口径·24% 安全区）');
  assert.ok(/return\s+max\(\s*16\s*,\s*round\(\s*h\s*\/\s*18\s*\)\)/.test(cut), '引擎横版/方形字幕竖直安全区仍＝round(h/18)（历史值·不动横版）');
  assert.ok(/margin_v\s*=\s*(?:_subtitle_vmargin_px\(\s*vw\s*,\s*vh\s*\)|st\.get\("marginV"\))/.test(cut), '未启用视频格式时仍用 _subtitle_vmargin_px；显式字幕边距由 st.get("marginV") 优先');
  assert.ok(/margin_v\s*=\s*_subtitle_vmargin_px\(\s*sw\s*,\s*sh\s*\)/.test(cut), '传统 SRT 烧字幕管道也必须走 _subtitle_vmargin_px（两条管道同口径·同一逻辑只留一处）');

  // —— 前端接线：引入纯函数 + stageStyle 把安全区写成 --se-sub-vmargin + 底/顶槽位 CSS 用它（拖成自由位置的走内联 \pos 不吃它）——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*subtitleVMarginPct[^}]*\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须引入 subtitleVMarginPct（字幕竖直安全区纯函数·单一可信来源）');
  assert.ok(/'--se-sub-vmargin':\s*subtitleVMarginPct\(w,\s*h\)\.toFixed\(3\)\s*\+\s*'%'/.test(ed), 'stageStyle 必须把竖直安全区写成 CSS 变量 --se-sub-vmargin（预览按画布横竖版取安全区·竖版 24%）');
  assert.ok(/\.se-sub-p-bottom\s*\{\s*bottom:\s*var\(--se-sub-vmargin,\s*6%\)/.test(ed), '底槽位字幕 bottom 必须由 var(--se-sub-vmargin) 驱动（竖版留 24%·与导出同口径·所见即所得）');
  assert.ok(/\.se-sub-p-top\s*\{\s*top:\s*var\(--se-sub-vmargin,\s*6%\)/.test(ed), '顶槽位字幕 top 也必须由 var(--se-sub-vmargin) 驱动（竖版顶部同样留 24%）');
  assert.ok(!/\.se-sub-p-bottom\s*\{\s*bottom:\s*6%\s*;/.test(ed), '底槽位不能再写死 6%（否则竖版留不到 24%·与导出对不上）');
});

test('录屏创作·智能海报 LOGO 去黑底 + 把所有字幕交 AI 总结（用户 2026-07-17）：LOGO 位图四周相连的黑实底抠成透明（LOGO 内部黑保留·白底彩底已透明不误伤）；整段字幕全文交对话模型看着当前预览帧一起总结·生图提示词本身只留摘要开头一小段', async () => {
  // 用户 2026-07-17 两件事：① 智能海报里的 LOGO 要透明背景（去黑底）——LOGO 常是「黑底 + 图形」的位图，直接叠在视频上会显出一块黑方框；
  //   ② 把「所有字幕」总结后连当前预览帧一起交给 AI（原来只截前 200 字、且没配账号知识时连截图/字幕都不交 AI）。
  //   做法＝去黑底是前端画布纯函数 keyOutDarkBackground（从四周边界做近黑连通域漫延·只抠与边界相连的黑背景·LOGO 内部黑不连边界故保留），只作用于叠上去这份、绝不改账号存的标准 LOGO；
  //   字幕总结＝前端把完整字幕当 summary 交上来 → 后端只要有截图/字幕/账号要点任一就把对话模型交给引擎 → 引擎让模型读完整段字幕 + 看着这帧提炼创意方向，生图提示词本身只留摘要开头 200 字防臃肿。

  // —— ① 纯函数 keyOutDarkBackground：只抠「与边界相连的近黑实底」，LOGO 内部黑完整保留；白底/彩底/已透明→一个都不动（诚实不误伤）——
  const T = await import('../../frontend/src/utils/timeline.js');
  const { keyOutDarkBackground } = T as any;
  // 造一张 5×5：外圈黑底(B)，中间一圈白(W)当护城河，正中一个黑点(K·代表 LOGO 内部的黑)。白护城河隔断漫延，正中黑绝不被吃掉。
  const mkRgba = (grid: string[][]): Uint8ClampedArray => {
    const h = grid.length, w = grid[0].length;
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const t = grid[y][x];
      if (t === 'W') { d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = 255; } // 白（远高于近黑阈值·当护城河/LOGO 主体）
      else { d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 255; } // 黑（B 外圈背景 / K 内部黑·同色，靠是否连边界区分命运）
    }
    return d;
  };
  const grid = [
    ['B', 'B', 'B', 'B', 'B'],
    ['B', 'W', 'W', 'W', 'B'],
    ['B', 'W', 'K', 'W', 'B'],
    ['B', 'W', 'W', 'W', 'B'],
    ['B', 'B', 'B', 'B', 'B'],
  ];
  const d = mkRgba(grid);
  const cleared = keyOutDarkBackground(d, 5, 5);
  assert.strictEqual(cleared, 16, '只把外圈 16 个「与边界相连的黑」抠透明（白护城河隔断·正中黑够不到），不多不少');
  assert.strictEqual(d[3], 0, '左上角黑底 alpha 必须清成 0（透明）');
  assert.strictEqual(d[(4 * 5 + 4) * 4 + 3], 0, '右下角黑底 alpha 必须清成 0（四周黑底都抠掉）');
  assert.strictEqual(d[(2 * 5 + 2) * 4 + 3], 255, 'LOGO 内部的黑（不与边界相连）必须完整保留 alpha=255（绝不把 LOGO 自己的黑吃掉）');
  assert.strictEqual(d[(2 * 5 + 1) * 4 + 3], 255, '白护城河像素原样保留（LOGO 主体不动）');

  // 白底/彩底：四角不近黑→一个像素都不动、返回 0（诚实不误伤本就没黑底的 LOGO）
  const white = new Uint8ClampedArray(4 * 4 * 4).fill(255);
  assert.strictEqual(keyOutDarkBackground(white, 4, 4), 0, '纯白底 LOGO：四角不近黑→返回 0、一个都不动');
  assert.ok(Array.from(white).every((v) => v === 255), '白底 LOGO 抠像后所有通道原样不变（含 alpha·绝不误伤）');
  // 已透明的角：本就没黑底→返回 0（不硬把已透明的当黑底再处理）
  const withHole = mkRgba([['B', 'B'], ['B', 'B']]);
  withHole[3] = 0; // 左上角先设成透明
  assert.strictEqual(keyOutDarkBackground(withHole, 2, 2), 0, '四角已有透明＝本就没黑底→返回 0（不误处理已透明的 LOGO）');
  // 退化入参：宽高非法 / 数据不够长→返回 0，绝不抛
  assert.strictEqual(keyOutDarkBackground(new Uint8ClampedArray(4), 5, 5, undefined), 0, '数据长度不够（<w*h*4）→返回 0，绝不抛');
  assert.strictEqual(keyOutDarkBackground(new Uint8ClampedArray(0), 0, 0), 0, '零尺寸→返回 0');

  // —— ② 前端接线：引入纯函数 + keyOutLogoBlackBackground 画布去黑底 + addBrandLogoOverlay 叠 LOGO 前先去黑底 + 智能海报把完整字幕当 summary 交上来 ——
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/import\s+\{[^}]*keyOutDarkBackground[^}]*\}\s+from\s+['"]\.(\.\/utils)?\/timeline['"]/.test(ed), '去黑底必须走 timeline 的 keyOutDarkBackground 纯函数（单一可信来源·2026-08-24 LOGO 抠图原语拆 studiometa·import 可在剪辑器或 studiometa）');
  assert.ok(/async function keyOutLogoBlackBackground\(/.test(ed), '必须有 keyOutLogoBlackBackground（画布把 LOGO 黑底抠成透明 PNG）');
  const kb = (ed.match(/async function keyOutLogoBlackBackground\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/getImageData\(/.test(kb) && /keyOutDarkBackground\(/.test(kb) && /toBlob\(/.test(kb), 'keyOutLogoBlackBackground 必须 getImageData→keyOutDarkBackground→toBlob(png)（画布纯客户端去黑底）');
  assert.ok(/if \(cleared <= 0\) return null/.test(kb), '本就没黑底（cleared<=0）必须回 null → 调用方用原图（诚实不误伤·绝不阻断出海报）');
  const abo = (ed.match(/async function addBrandLogoOverlay\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/const keyed\s*=\s*await keyOutLogoBlackBackground\(blob\)/.test(abo), 'addBrandLogoOverlay 叠 LOGO 前必须先去黑底（keyOutLogoBlackBackground）');
  assert.ok(/URL\.createObjectURL\(keyed \|\| blob\)/.test(abo), '去黑底成功用透明 PNG、失败退原图（keyed || blob）——绝不因去黑底失败挡住叠 LOGO');
  // 智能海报把「所有字幕」当 summary 交上来（不再只截前 200 字）
  const mp = (ed.match(/async function makeSmartPoster\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/const summary\s*=\s*text \|\| ''/.test(mp), '智能海报必须把完整字幕全文当 summary 交给后端（用户：把所有字幕交 AI 总结·不再只截前 200 字）');
  assert.ok(!/const summary\s*=\s*[^;]*\.slice\(0,\s*200\)/.test(mp), 'summary 绝不能再在前端截成前 200 字（那样 AI 读不到整段字幕·总结就不全）');

  // —— ③ 后端：只要配了对话模型，且有账号要点 / 截图 / 字幕任一，就把对话模型交给引擎（原来只在有账号要点时才交·截图字幕白抓）——
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/providers\.length && \(context \|\| body\.frameImage \|\| String\(body\.summary \?\? ''\)\.trim\(\)\)\) chatProvider = providers\[0\]/.test(routesSrc), '后端必须在「有账号要点 / 有预览帧 / 有字幕」任一时把当前对话模型交给引擎（绝不再因没账号知识就让截图/字幕白抓）');

  // —— ④ 引擎：cmd_studio_poster 触发条件含 summary（有字幕就走对话模型总结）；build_poster_prompt 把摘要截到开头 200 字（防整段字幕塞进生图提示词）——
  const cliSrc = readCliSrc();
  assert.ok(/if ctx or has_frame or summary:/.test(cliSrc), '引擎触发对话模型总结这步必须在「有账号要点 / 有截图 / 有字幕」任一时进行（把所有字幕交 AI 总结正是在这里·build_poster_brief_user 带完整 summary）');
  const studioCore = readStudioCoreSrc().replace(/\r\n/g, '\n');
  assert.ok(/summary_brief\s*=\s*\(summary or ""\)\.strip\(\)/.test(studioCore) && /if len\(summary_brief\) > 200:\s*\n\s*summary_brief\s*=\s*summary_brief\[:200\]/.test(studioCore), '引擎 build_poster_prompt 必须把摘要截到开头 200 字（整段字幕全文交 AI 总结、但生图提示词本身只留开头一小段防臃肿/跑偏）');
});

test('录屏创作·时间线多选 + 批量操作（用户 2026-07-17）：Ctrl/⌘ 点选 + 左键框选多选，多选后批量删除 / 去掉声音 / 清理杂音 / 统一音量·选中集合单一可信来源、一步可撤销·声音三项只作用有声段（字幕/图片跳过）', () => {
  // 用户 2026-07-17：下方轨道里的各类素材，按住 Ctrl 点击可多选，也可按住左键框选多选；多选后可批量操作（删除 / 去掉声音 / 清理杂音 / 统一音量等）。
  //   做法＝把选中改成「集合」这一个单一可信来源（selectedIds），selectedClipId 退成「集合里最后一个」的派生值（右侧单条属性面板仍针对它）；
  //   Ctrl/⌘ 点片段＝toggleInSelection 加减、轨道空白处按住左键拖出框＝命中各 .se-clip 一起选中；≥2 段时右侧显批量条，动作把对各段的纯操作串成一份工程只 commit 一次。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // ① 选中＝集合·单一可信来源：selectedIds 是数组 ref，selectedClipId 派生成「最后一个」的 computed（不再各处直接写 .value）
  assert.ok(/const selectedIds\s*=\s*ref<string\[\]>\(\[\]\)/.test(ed), 'selectedIds 必须是选中片段 id 的数组 ref（多选的单一可信来源）');
  assert.ok(/const selectedClipId\s*=\s*computed<string \| null>\([\s\S]*?selectedIds\.value/.test(ed), 'selectedClipId 必须退成从 selectedIds 派生的 computed（集合里最后一个·右侧单条属性面板仍针对它）');
  assert.ok(/const multiCount\s*=\s*computed<number>\([\s\S]*?selectedIds\.value\.length/.test(ed), 'multiCount 必须＝选中数量（≥2 才显批量条）');
  assert.ok(!/selectedClipId\.value\s*=[^=]/.test(ed), 'selectedClipId 已是派生 computed·任何地方都不能再直接写它（改选中一律走 selectOnly / clearSelection / toggleInSelection·单一可信来源）');
  assert.ok(/function selectOnly\(/.test(ed) && /function clearSelection\(/.test(ed) && /function toggleInSelection\(/.test(ed), '必须有 selectOnly / clearSelection / toggleInSelection 三个改选中的唯一出口');

  // ② Ctrl/⌘ 点选：beginDrag 里按住修饰键点片段体＝加减多选、不启动拖拽
  const bd = (ed.match(/function beginDrag\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/e\.ctrlKey \|\| e\.metaKey/.test(bd) && /toggleInSelection\(/.test(bd), 'Ctrl/⌘ + 左键点片段必须 toggleInSelection 加减多选（不启动拖拽）');
  assert.ok(/selectOnly\(clipId\)/.test(bd), '普通点片段仍是「只选它」再拖（selectOnly）');

  // ③ 左键框选：.se-tracks 空白处按下走 onTracksPointerDown（不再直接 seekFromEvent）；拖出框命中各 .se-clip；没拖动＝当普通点击跳播放头
  assert.ok(/class="se-tracks"[^>]*@pointerdown="onTracksPointerDown"/.test(ed), '轨道空白处按下必须走 onTracksPointerDown（框选入口·替掉原来的直接 seekFromEvent）');
  assert.ok(/function onTracksPointerDown\(/.test(ed) && /function onMarqueeMove\(/.test(ed) && /function onMarqueeUp\(/.test(ed), '必须有框选三段：onTracksPointerDown / onMarqueeMove / onMarqueeUp');
  const mm = (ed.match(/function onMarqueeMove\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/querySelectorAll\('\.se-clip\[data-clip-id\]'\)/.test(mm), '框选必须据各 .se-clip[data-clip-id] 的真实位置做命中（跨多轨也框得到）');
  assert.ok(/getBoundingClientRect\(\)/.test(mm) && /selectedIds\.value\s*=/.test(mm), '框选必须按矩形相交把命中片段写进 selectedIds（多轨框选）');
  const mu = (ed.match(/function onMarqueeUp\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/seekFromEvent\(/.test(mu), '框选没真拖动＝当普通点击、仍跳播放头（保留原空白点击行为）');
  assert.ok(/:data-clip-id="clip\.id"/.test(ed), '每个时间线片段块必须带 data-clip-id（供框选命中检测）');
  assert.ok(/:class="\{ on: isSelected\(clip\.id\) \}"/.test(ed), '片段高亮改成 isSelected(clip.id)（选中集合里就点亮·支持多段同时高亮）');
  assert.ok(/v-if="marquee"[\s\S]{0,120}class="se-marquee"/.test(ed), '必须渲染框选矩形（v-if="marquee" 的 .se-marquee）');

  // ④ 批量条：≥2 段时右侧显示，五个批量动作到位（删除 / 波纹删除 / 去声 / 清杂音 / 统一音量）
  assert.ok(/v-if="multiCount >= 2"/.test(ed), '选了 2 段及以上必须显示「批量操作」条（v-if="multiCount >= 2"）');
  assert.ok(/批量删除/.test(ed) && /@click="removeSelected"/.test(ed), '批量条必须有「批量删除」（走 removeSelected·批量）');
  assert.ok(/@click="rippleDeleteSelected"/.test(ed), '批量条必须有「波纹删除」（走 rippleDeleteSelected·批量）');
  assert.ok(/@click="batchToggleEffect\('mute'\)"/.test(ed), '批量条必须有「去掉声音」（batchToggleEffect mute）');
  assert.ok(/@click="batchToggleEffect\('denoise'\)"/.test(ed), '批量条必须有「清理杂音」（batchToggleEffect denoise）');
  assert.ok(/@click="batchToggleEffect\('loudnorm'\)"/.test(ed), '批量条必须有「统一音量」（batchToggleEffect loudnorm）');

  // ⑤ 批量动作实现：删除类遍历 selectedExisting 只 commit 一次 + 清空选中；声音类只对「有声段」selectedAudioIds、跳过字幕/图片；主流剪辑式批量开关（全挂了再点＝全摘）
  const rs = (ed.match(/function removeSelected\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/selectedExisting\.value/.test(rs) && /for \(const id of ids\)/.test(rs) && /commit\(/.test(rs) && /clearSelection\(\)/.test(rs), '批量删除必须遍历 selectedExisting、只 commit 一次（一步撤销）、删完清空选中');
  const bt = (ed.match(/function batchToggleEffect\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/selectedAudioIds\.value/.test(bt), '声音类批量只作用到「有声音的片段」selectedAudioIds（字幕/图片自动跳过）');
  assert.ok(/removeClipEffect\(/.test(bt) && /setClipEffect\(/.test(bt), '批量声音开关：这批全挂了＝整批 removeClipEffect 摘掉，否则整批 setClipEffect 补挂（主流剪辑式批量开关）');
  assert.ok(/const selectedAudioIds\s*=\s*computed[\s\S]{0,260}kind === 'video' \|\| [\s\S]{0,40}kind === 'audio'/.test(ed), 'selectedAudioIds 必须据素材种类只留视频/音频段（图片/字幕无声不算·去声等对它们没意义）');

  // ⑥ Esc 取消这一批多选；删除键单选删 1 段、多选删一批（canDelete 据 selectedExisting）
  assert.ok(/e\.key === 'Escape' && multiCount\.value >= 2[\s\S]{0,60}clearSelection\(\)/.test(ed), '多选时按 Esc 必须取消这一批选中');
  assert.ok(/const canDelete\s*=\s*computed\([\s\S]*?selectedExisting\.value\.length > 0/.test(ed), 'canDelete 必须据 selectedExisting（单选/多选都算·删除键与工具条删除按钮共用）');
});

test('录屏创作·把录制结果页信息搬进剪辑器（E·第五批·源信息：分辨率 + 没录到声音）：剪辑器如实显示素材真实分辨率·录制无声时提前提醒（打开的本机文件音轨未知则绝不瞎报无声）', () => {
  // E 第五批＝把结果页那两条「信息」也搬进剪辑器，好让剪辑器成为结果页的完整超集、旧结果页可以干净退役：
  //   ① 分辨率——剪辑器本就有素材真实像素（srcDims，props.videoWidth/Height 或读元数据自探），只是没显示出来，补一处如实显示；
  //   ② 没录到声音——录制流里若一条音频轨都没有（recHadAudio=false），要在剪辑器里提前提醒（否则用户点「声音处理」才发现是哑的）。
  //   诚实红线：hasAudio 是可选三态——true=有声、false=确定没声、undefined=未知（打开的本机文件我们没探过音轨）。
  //     「没录到声音」提醒必须严格只在 hasAudio===false 时出（=== false，不能用 !hasAudio），否则打开本机文件（undefined）会被瞎报「无声」——那是假话。改前必红：此刻这两条信息都没进剪辑器。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');
  const panel = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // ① 剪辑器如实显示素材真实分辨率（源尺寸 srcDims，非会随竖/横切换变的画布尺寸）
  assert.ok(/srcDims\.value\.w[\s\S]{0,80}srcDims\.value\.h|srcDims\.value\.h[\s\S]{0,80}srcDims\.value\.w/.test(ed), '剪辑器必须据素材真实分辨率 srcDims 组出「宽×高」文本');
  assert.ok(/srcResText|srcRes\b/.test(ed), '剪辑器必须有源分辨率显示（srcResText）供模板呈现');

  // ② 没录到声音：可选三态 prop hasAudio + 严格 === false 才提醒（undefined 未知绝不瞎报）
  assert.ok(/hasAudio\?\s*:\s*boolean/.test(ed), '剪辑器必须接可选三态 prop hasAudio?: boolean（true 有声 / false 确定没声 / undefined 未知）');
  assert.ok(/hasAudio\s*===\s*false/.test(ed), '「没录到声音」提醒必须严格 hasAudio===false 才出（打开本机文件音轨未知=undefined 时绝不瞎报无声）');
  assert.ok(/没录到声音/.test(ed), '剪辑器里录制无声时要有「没录到声音」的如实提醒');

  // ③ 父面板把「有没有录到声音」如实喂进剪辑器（录制走 recHadAudio；打开文件音轨未知，别硬塞 false）
  assert.ok(/:has-audio=/.test(panel), 'StudioPanel 必须把 hasAudio 传进 StudioEditor（否则剪辑器无从判断这段是不是哑的）');
  assert.ok(/editorHadAudio/.test(panel), 'StudioPanel 必须有 editorHadAudio 状态承接「录制这段有没有声音」');
  assert.ok(/editorHadAudio\.value\s*=\s*recHadAudio\.value/.test(panel), '进剪辑器（录制路径）时必须把 recHadAudio 如实传给 editorHadAudio');
  assert.ok(/editorHadAudio\.value\s*=\s*undefined/.test(panel), '打开本机文件路径音轨未知，editorHadAudio 必须置 undefined（绝不瞎报无声）');
});

test('录屏创作·一键自动字幕→在时间线上生成「可编辑的字幕轨」（用户 2026-07-15「所有编辑都要能在预览实时看到」）：识别逐句字幕→建可逐句编辑的字幕轨（改字 / 改样式 / 预览实时可见 / 导出随片烧）·绝不再一次性烧死一个文件·no_timing 时如实回吐整段文字（不丢字）·需配 ASR 才可用', () => {
  // 旧做法：ok:true 时把逐句字幕硬烧回整段原录像、推一个视频产物到结果区——用户改不了、也看不到生效前后。
  //   新做法：studioAutoSubtitle 返回 {ok, cues?, transcript?, corrected?, reason?, message?}。ok:true→拿逐句 cues（毫秒）换算成秒、
  //   用 addSubtitleTrack 在视频轨下方长出一条可编辑的「字幕轨」，选中第一句进字幕编辑器；ok:false 且 reason='no_timing'→
  //   识别到文字但没逐句时间轴、切不出逐句字幕，必须把整段文字原样回吐（诚实软回退·绝不假装出字幕、更不丢字）；没配 ASR→400 经 catch 如实报。
  const ed = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 复用 api/studio.ts 现成 studioAutoSubtitle（不在剪辑器里另造识别逻辑）；建字幕轨复用 timeline 现成 addSubtitleTrack（同一逻辑只留一处）
  assert.ok(/import\s+\{[^}]*studioAutoSubtitle[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(ed), '剪辑器必须引入 studioAutoSubtitle');
  assert.ok(/import\s+\{[\s\S]*?\baddSubtitleTrack\b[\s\S]*?\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(ed), '剪辑器必须从 timeline 引入 addSubtitleTrack（在时间线上建可编辑字幕轨·不另造）');
  assert.ok(/studioAutoSubtitle\s*\(/.test(ed), '「一键自动字幕」必须真调 studioAutoSubtitle');

  // 用户看得见的按钮 + 处理器接线
  assert.ok(/一键自动字幕/.test(ed), '剪辑器里要有「一键自动字幕」按钮');
  assert.ok(/@click="doAutoSubtitle"/.test(ed), '按钮必须接上 doAutoSubtitle 处理器');
  assert.ok(/opBusy\s*===\s*'autosub'/.test(ed), '识别中状态仍走同一 opBusy 串态（与别的操作共用单态·干净互斥）');

  // 核心：成功分支必须建「可编辑字幕轨」，绝不再烧成一个一次性文件
  const doFn = (ed.match(/async function doAutoSubtitle\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(doFn, '必须能定位 doAutoSubtitle 函数体');
  assert.ok(/addSubtitleTrack\s*\(/.test(doFn), '成功分支必须用 addSubtitleTrack 在时间线上建可编辑字幕轨');
  assert.ok(/\/\s*1000/.test(doFn), '引擎 cues 是毫秒、时间线是秒——必须换算（/1000）后再建轨');
  assert.ok(/commit\s*\(/.test(doFn), '建好字幕轨必须 commit 落进项目（可撤销 / 重做）');
  assert.ok(/selectOnly\(`\$\{[\s\S]*?\}-sub-1`\)/.test(doFn), '建完必须选中第一句字幕段（右侧随即变成字幕编辑器·改字 / 改样式）');
  assert.ok(!/opResults\.value\.unshift/.test(doFn), '一键自动字幕绝不再往结果区推烧好的成片（改成可编辑字幕轨·不产一次性文件）');
  assert.ok(!/r\.url/.test(doFn), 'doAutoSubtitle 不该再读 r.url（不再产成品文件·而是拿 cues 建轨）');

  // no_timing 诚实软回退：识别到文字但没时间轴时，既要留下诚实说明、也要把整段文字原样带回、绝不丢
  assert.ok(/reason\s*===\s*'no_timing'/.test(ed), '必须识别 no_timing 软回退分支（识别到文字但没逐句时间轴·不能当成功）');
  assert.ok(/autosubTranscript\s*\.value\s*=\s*r\.transcript/.test(ed), 'no_timing 时必须把识别到的整段文字原样接住（绝不悄悄丢字）');
  assert.ok(/v-if="autosubNote"/.test(ed), '模板必须有回执区（v-if="autosubNote"·成功说明已建几句字幕轨 / no_timing 说明为何没建成）');
  assert.ok(/autosubTranscript/.test(ed) && /<textarea[^>]*readonly/.test(ed), 'no_timing 回吐区必须把整段文字放进只读文本框给用户（可复制·不丢）');

  // 字幕轨点选即进字幕编辑器（改字 + 改样式）——这条编辑闭环必须在（REQ 2 的「点字幕轨→右侧成字幕编辑器」）
  assert.ok(/selectedTrackKind[\s\S]{0,40}===\s*'text'/.test(ed) || /=== 'text'[\s\S]{0,40}字幕/.test(ed), '选中字幕（text）段时右侧必须切成字幕编辑器（改字 / 改样式）');
  assert.ok(/applyText\s*\(/.test(ed) && /setClipText/.test(ed), '字幕编辑器改字必须复用 setClipText（同一套编辑动作·不另造）');

  // 诚实前置条件：自动字幕依赖服务端已配语音识别（ASR），要如实提示、不夸大成随处可用
  assert.ok(/语音识别|ASR|识别不出.*别的通道|需已配置/.test(ed), '必须如实提示一键自动字幕依赖已配置的语音识别（没配时经 catch 报错·不误导）');
});

test('录屏创作·时间线导出前端接口 studioTimelineExport：参数走体首行 _params·octet-stream 直传录像·NDJSON 边导边推·打 /api/studio/timeline-export', () => {
  // 导出接口与 studioAutocut 同形：录像字节流式落盘；段清单等小数据 2026-09-12 起改走**请求体首行** {"_params":…}
  //   （审查发现③：塞查询串会撞 Node 16KB 头上限——自动字幕整轨必 431）。后端两路都认（查询串照旧·老客户端零回归）。
  const src = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+async\s+function\s+studioTimelineExport\s*\(/.test(src), '必须导出 studioTimelineExport（时间线导出走它）');
  assert.ok(/\/api\/studio\/timeline-export/.test(src), '必须打后端 /api/studio/timeline-export');
  assert.ok(/params\.segments\s*=\s*opts\.segments/.test(src), 'segments 必须装进 _params 体首行（③：不再塞查询串撞头上限）');
  assert.ok(/JSON\.stringify\(\s*\{\s*_params:\s*params\s*\}\s*\)\s*\+\s*'\\n'/.test(src), '体首行必须是 {"_params":params}+"\\n"（与后端剥头器线规一致）');
  assert.ok(/studioTimelineExport[\s\S]{0,900}studioBlobJob/.test(src) && /async function studioBlobJob[\s\S]{0,2000}readNdjsonStream\s*\(/.test(src), '必须逐行读 NDJSON（2026-08-25 骨架拆 studioBlobJob·端点走它·骨架里逐行读·别等整段读完）');
  assert.ok(/async function studioBlobJob[\s\S]{0,2000}onStatus\?\./.test(src), '收到 status 事件必须透给 onStatus 实时上屏（骨架 studioBlobJob 内·12 端点同一条管道）');
  // C 追加：目标画布（竖/横/方）也随体首行带上——导出真按所选画布出片，不是只改预览的半截假功能
  assert.ok(/if\s*\(\s*opts\.canvas\s*\)\s*params\.canvas\s*=\s*opts\.canvas/.test(src), 'canvas 给定时必须装进 _params 体首行（导出真按目标画布出片）');
});

test('录屏创作·时间线导出后端路由 /timeline-export：空段先 400 挡住·spawn 引擎 studio-timeline-export·经共用收尾 streamExportRunAndSave 落媒体库回同源 URL', () => {
  // 与 /autocut 同形：先把 segments 解析+校验干净（坏/空一律 400·在收录像字节之前就诚实挡住），
  //   再流式收录像→切成 NDJSON「边导边推」的收尾交给共用 streamExportRunAndSave（spawn 引擎→ffmpeg 逐段切拼→成片落媒体库回同源 URL·三条导出路径同一逻辑只留一处）。
  const src = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/r\.post\(\s*['"]\/timeline-export['"]/.test(src), '必须注册 POST /timeline-export 路由');
  assert.ok(/['"]studio-timeline-export['"]/.test(src), '必须 spawn 引擎 studio-timeline-export 子命令');
  assert.ok(/\/timeline-export[\s\S]{0,1200}segments[\s\S]{0,800}status\(400\)/.test(src), '解析不出/空 segments 必须 400（先挡住·不白收一大坨录像）');
  // 单素材路由本体（从 r.post('/timeline-export' 起到下一个 r.post( 之前）：把「spawn 引擎+落媒体库+NDJSON 事件」收尾交给共用 streamExportRunAndSave
  const sStart = src.search(/r\.post\(\s*['"]\/timeline-export['"]/);
  const sAfter = src.slice(sStart + 24);
  const sEnd = sAfter.search(/\n\s*r\.post\(/);
  const sBlock = sEnd === -1 ? sAfter : sAfter.slice(0, sEnd);
  assert.ok(/streamExportRunAndSave\(\s*['"]studio-timeline-export['"]/.test(sBlock), '单素材路由必须调共用收尾 streamExportRunAndSave（子命令 studio-timeline-export）');
  // 共用收尾 streamExportRunAndSave 本体：成片落媒体库 media.saveStream + NDJSON result（单/多素材/画中画三路共用·同一逻辑只留一处）
  const saveStart = fs.readFileSync(new URL('../src/studio/export-run.ts', import.meta.url), 'utf8').search(/export\s+async\s+function\s+streamExportRunAndSave/);
  const saveRest = fs.readFileSync(new URL('../src/studio/export-run.ts', import.meta.url), 'utf8').slice(saveStart);
  const saveNext = saveRest.search(/\nexport\s/);
  const saveHelper = saveNext === -1 ? saveRest : saveRest.slice(0, saveNext);
  assert.ok(/media\.saveStream/.test(saveHelper), '共用收尾必须落媒体库 media.saveStream（回同源 URL·和 autocut 一致）');
  assert.ok(/type:\s*['"]result['"]/.test(saveHelper), '导出成功必须走 NDJSON result 事件回 {url,bytes,report}');
});

test('录屏创作·多素材时间线导出后端路由 /timeline-export-multi：流式收 N 段字节走共用 receiveMultiFileBody·必给画布·共用多素材段解析器·spawn 引擎 studio-timeline-export-multi·经共用收尾落媒体库', () => {
  // 多素材版请求体＝「一行 JSON 头（到第一个换行）+ 随后 N 段素材字节顺序拼接」：头里 files[].bytes 声明每段长度，
  //   流式收字节这套骨架抽进共用 receiveMultiFileBody（边收边写盘·绝不进内存·总量 4GB 上限·条数上限 MAX_FILES·同一逻辑只留一处）。
  //   段形状 [source,start,end(,effects)]、source＝取自第几个素材（0 基），走与单素材共用的 parseTimelineSegmentsMulti；多素材各尺寸不一→必须给画布（缺画布 400）；
  //   收尾切成 NDJSON「边导边推」走共用 streamExportRunAndSave（spawn 引擎 studio-timeline-export-multi→逐段归一拼接→成片落媒体库回同源 URL）。
  const src = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/r\.post\(\s*['"]\/timeline-export-multi['"]/.test(src), '必须注册 POST /timeline-export-multi 路由');
  // 只截取「多素材路由本体」再断言（从 r.post('/timeline-export-multi' 起到下一个 r.post( 之前为止）
  const mStart = src.search(/r\.post\(\s*['"]\/timeline-export-multi['"]/);
  const after = src.slice(mStart + 30);
  const mEnd = after.search(/\n\s*r\.post\(/);
  const block = mEnd === -1 ? after : after.slice(0, mEnd);
  // 流式收 N 段字节走共用 receiveMultiFileBody（不在路由里内联那套骨架）+ 共用多素材段解析器 + 空段/缺画布 400 + 转发 srcPaths + 共用收尾
  assert.ok(/receiveMultiFileBody\(/.test(block), '必须调共用的流式收字节器 receiveMultiFileBody（边收边写盘·同一逻辑只留一处）');
  assert.ok(/parseTimelineSegmentsMulti\(/.test(block), '必须调共用的 parseTimelineSegmentsMulti 解析多素材段（同一逻辑只留一处）');
  assert.ok(/segments\.length\s*===\s*0[\s\S]{0,200}status\(400\)/.test(block), '解析不出/空 segments 必须 400（不白拼）');
  assert.ok(/parseExportCanvas\(/.test(block), '必须调共用的 parseExportCanvas 解析画布');
  assert.ok(/!canvas[\s\S]{0,300}status\(400\)/.test(block), '缺画布必须 400（多素材拼接必须给定画布尺寸·无法凭空拼起）');
  assert.ok(/srcPaths/.test(block), '必须把 N 个临时文件路径 srcPaths 转发给引擎子进程');
  assert.ok(/streamExportRunAndSave\(\s*['"]studio-timeline-export-multi['"]/.test(block), '收尾必须调共用 streamExportRunAndSave（子命令 studio-timeline-export-multi）');

  // 共用流式收字节器 receiveMultiFileBody 本体：以第一个换行 0x0A 攒 JSON 头·读 files 清单·素材条数上限 MAX_FILES（同一逻辑只留一处·多素材/画中画共用）
  const recvStart = src.search(/export\s+async\s+function\s+receiveMultiFileBody/);
  const recvRest = src.slice(recvStart);
  const recvNext = recvRest.search(/\nexport\s/);
  const recvHelper = recvNext === -1 ? recvRest : recvRest.slice(0, recvNext);
  assert.ok(/indexOf\(0x0A\)/.test(recvHelper), '必须以第一个换行（0x0A）为界攒出首行 JSON 头（其后为素材字节）');
  assert.ok(/headerObj\.files/.test(recvHelper), '必须从 JSON 头读 files 清单（各素材扩展名+声明字节数）');
  assert.ok(/MAX_FILES/.test(recvHelper), '必须有素材条数上限 MAX_FILES（防滥用）');

  // 共用收尾 streamExportRunAndSave 本体：成片落媒体库 media.saveStream + NDJSON result
  const saveStart = fs.readFileSync(new URL('../src/studio/export-run.ts', import.meta.url), 'utf8').search(/export\s+async\s+function\s+streamExportRunAndSave/);
  const saveRest = fs.readFileSync(new URL('../src/studio/export-run.ts', import.meta.url), 'utf8').slice(saveStart);
  const saveNext = saveRest.search(/\nexport\s/);
  const saveHelper = saveNext === -1 ? saveRest : saveRest.slice(0, saveNext);
  assert.ok(/media\.saveStream/.test(saveHelper), '成片必须落媒体库 media.saveStream（回同源 URL）');
  assert.ok(/type:\s*['"]result['"]/.test(saveHelper), '导出成功必须走 NDJSON result 事件回 {url,bytes,report}');

  // engine-run 的子命令联合类型必须认得 studio-timeline-export-multi（否则 runEngineStudio 编译期就拦下·根本 spawn 不出去）
  const eng = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/['"]studio-timeline-export-multi['"]/.test(eng), 'engine-run.ts 的 runEngineStudio 子命令联合类型必须包含 studio-timeline-export-multi');
});

test('录屏创作·画中画合成导出后端路由 /timeline-export-composite：流式收 N 段字节走共用 receiveMultiFileBody·校验底轨时间线/画布/叠加层·spawn 引擎 studio-timeline-export-composite·经共用收尾落媒体库', () => {
  // 画中画合成版请求体与多素材同构（一行 JSON 头 + N 段素材字节·共用 receiveMultiFileBody 流式落盘），头里多带一个 overlays 数组；
  //   底轨时间线（parseTimelineSegmentsMulti）+ 画布（parseExportCanvas）+ 叠加层（parseOverlays·越界/零时长/零面积逐个剔除）全在本机校验，全过才收尾；
  //   收尾走共用 streamExportRunAndSave（spawn 引擎 studio-timeline-export-composite→底轨之上叠画中画+混音→成片落媒体库回同源 URL）。改前必红：此路由尚不存在。
  const src = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/r\.post\(\s*['"]\/timeline-export-composite['"]/.test(src), '必须注册 POST /timeline-export-composite 路由');
  // 只截取「画中画合成路由本体」再断言（从 r.post('/timeline-export-composite' 起到下一个 r.post( 之前为止）
  const cStart = src.search(/r\.post\(\s*['"]\/timeline-export-composite['"]/);
  const cAfter = src.slice(cStart + 34);
  const cEnd = cAfter.search(/\n\s*r\.post\(/);
  const block = cEnd === -1 ? cAfter : cAfter.slice(0, cEnd);
  assert.ok(/receiveMultiFileBody\(/.test(block), '必须调共用的流式收字节器 receiveMultiFileBody（与多素材版共用·同一逻辑只留一处）');
  assert.ok(/parseTimelineSegmentsMulti\(/.test(block), '底轨必须调共用的 parseTimelineSegmentsMulti 解析（同一逻辑只留一处）');
  assert.ok(/segments\.length\s*===\s*0[\s\S]{0,200}status\(400\)/.test(block), '底轨解析不出/空 segments 必须 400（不白合成）');
  assert.ok(/parseExportCanvas\(/.test(block), '必须调共用的 parseExportCanvas 解析画布');
  assert.ok(/!canvas[\s\S]{0,300}status\(400\)/.test(block), '缺画布必须 400（画中画合成必须给定画布尺寸·无法凭空叠起）');
  assert.ok(/parseOverlays\(/.test(block), '画中画叠加层必须调 parseOverlays 校验（越界/零时长/零面积逐个剔除·绝不透脏框）');
  assert.ok(/parseAudios\(/.test(block), '纯音频轨（字幕配音/配乐）必须调 parseAudios 校验（越界/零时长逐条剔除·绝不透脏值·字幕配音靠它混进成片音轨）');
  assert.ok(/audios\.length\s*\?\s*\{\s*audios\s*\}/.test(block), '有音频轨才把 audios 带进引擎载荷（缺则不带·零回归：现有合成导出丝毫不变）');
  assert.ok(/streamExportRunAndSave\(\s*['"]studio-timeline-export-composite['"]/.test(block), '收尾必须调共用 streamExportRunAndSave（子命令 studio-timeline-export-composite）');

  // engine-run 的子命令联合类型必须认得 studio-timeline-export-composite（否则编译期就拦下·根本 spawn 不出去）
  const eng = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/['"]studio-timeline-export-composite['"]/.test(eng), 'engine-run.ts 的 runEngineStudio 子命令联合类型必须包含 studio-timeline-export-composite');
});

// —— 4.1 一键成片能力图 studioEngineCapabilityMap（把「能力探测」压成引擎要的布尔能力图）——
//   铁律：从**同一份** studioCapabilities roles 派生，绝不另立第二套判定（否则重演「探测说能用、真点又报错」）；
//   缺哪路模型对应位就是 false，引擎据此把那一步诚实跳过（降级红线：零模型也能出原片直通/确定性剪辑草稿）。
test('录屏创作·一键成片能力图 studioEngineCapabilityMap：空配置六路全 false（引擎每步诚实跳过仍出片）·配对话模型 dialogue+vision 亮其余不误亮·逐位等于 roles 的 ready（同源派生）', async () => {
  const { studioCapabilities: caps0, studioEngineCapabilityMap } = await import('../src/studio/capabilities.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-capmap-'));
  try {
    const vault = new Vault(dir);
    const models = new ModelStore(dir, vault);
    const U = 'w';
    // 空配置：一个模型都没配 → 六路能力全 false（引擎据此把每一步都诚实跳过·仍能出原片直通草稿）
    let map = studioEngineCapabilityMap(caps0(models, U));
    for (const k of ['dialogue', 'vision', 'asr', 'voice', 'image', 'music'] as const) {
      assert.equal(map[k], false, `空配置下 ${k} 必须 false（缺模型即诚实跳过那一步）`);
    }
    // 配一个对话模型 → dialogue 与 vision（识图由对话模型兼任）亮；生图/语音识别/语音合成/音乐仍 false（没配就诚实不点亮）
    models.upsertProvider(U, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    map = studioEngineCapabilityMap(caps0(models, U));
    assert.equal(map.dialogue, true, '配了对话模型 dialogue 必须 true（一键成片智能剪辑走 AI）');
    assert.equal(map.vision, true, '视觉理解由对话模型兼任·随之 true');
    assert.equal(map.asr, false, '没配语音识别 asr 仍 false（智能字幕那步该跳过就跳过）');
    assert.equal(map.voice, false, '没配语音合成 voice 仍 false（智能解说那步诚实跳过）');
    assert.equal(map.image, false, '没配生图 image 仍 false（封面海报那步诚实跳过）');
    assert.equal(map.music, false, '没配音乐 music 仍 false（智能配乐那步诚实跳过）');
    // 铁律·同源派生：能力图每一位都恰等于 roles 里对应用途的 ready（绝不另立第二套判定）
    const caps = caps0(models, U);
    const m2 = studioEngineCapabilityMap(caps);
    for (const role of caps.roles) {
      assert.equal(m2[role.key], role.ready, `能力图 ${role.key} 必须与能力探测 roles 的 ready 完全一致（同一份派生·同一逻辑只留一处）`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('录屏创作·时间线导出引擎执行层：cli 有 cmd_studio_timeline_export 且注册 studio-timeline-export·screencut 有 export_segments 复用 render_keep_segments', () => {
  // 引擎侧复用已在库的切+拼纯核（build_concat_filter/render_keep_segments），绝不另造一套 ffmpeg 编排。
  //   export_segments：逐段夹紧到 [0,duration]、丢零长段、没段回 no_segments、有段则 render_keep_segments 出片。改前必红：这两处尚不存在。
  const cli = readCliSrc();
  assert.ok(/def\s+cmd_studio_timeline_export\s*\(/.test(cli), 'cli.py 必须有 cmd_studio_timeline_export 处理器');
  assert.ok(/add_parser\(\s*['"]studio-timeline-export['"]/.test(cli), '必须注册 studio-timeline-export 子命令解析器');
  assert.ok(/set_defaults\(\s*func=(?:_c\.)?cmd_studio_timeline_export\s*\)/.test(cli), '子命令必须挂上 cmd_studio_timeline_export');
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,2100}screencut\.export_segments\s*\(/.test(cli), '处理器必须调 screencut.export_segments（复用引擎切+拼纯核）');
  assert.ok(/cmd_studio_timeline_export[\s\S]{0,1000}segments/.test(cli), '处理器必须从 stdin 读 segments 并校验');

  const cut = readScreencutSrc();
  assert.ok(/def\s+export_segments\s*\(/.test(cut), 'screencut.py 必须有 export_segments（按时间线段导出）');
  assert.ok(/def\s+export_segments[\s\S]{0,3600}render_keep_segments\s*\(/.test(cut), 'export_segments 必须复用 render_keep_segments（trim+concat 切拼·别另造一套 ffmpeg 编排）');
  assert.ok(/def\s+export_segments[\s\S]{0,2000}no_segments/.test(cut), '没有可导出的段必须回 reason=no_segments（如实告知·不产假片）');
});

test('录屏创作·剪辑器「导出成片」按钮变真：接线 timelineExportSegments＋studioTimelineExport·取 videoUrl 字节·诚实标注空档不产黑场·画中画已接·拖拽改位缩放也已接·仅旋转透明度待接', () => {
  // Loop 6 把「导出」从 disabled 占位变成真能出片：算出时间线段→取录像字节→打后端导出→拿回同源 URL 可下载。
  //   诚实边界必须写在用户看得到处：主视频轨顺拼·空档不产黑场·画中画（叠加轨）已端到端接通、各带原声混音·小窗还能在预览里拖动改位/拖四角缩放（REQ 4e）·仅剩「旋转/透明度」等更花的变换未接——绝不夸大、也不谎称尚未接入。
  //   改前必红：当前导出按钮还写死 disabled、组件也没 import 这两个函数。
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 真接线两个纯核/接口（别在组件里另拼 ffmpeg 参数）
  assert.ok(/\btimelineExportSegments\b/.test(src), '必须用 timeline 的 timelineExportSegments 算导出段（单一可信来源）');
  assert.ok(/import\s+\{[^}]*studioTimelineExport[^}]*\}\s+from\s+['"]\.\.\/api\/studio['"]/.test(src), '必须从 ../api/studio 引入 studioTimelineExport');
  // 导出按钮不再写死 disabled、要有点击处理（点了真导出）
  const exportBtn = (src.match(/<button[^>]*class="se-export"[^>]*>/) || [''])[0];
  assert.ok(/@click/.test(exportBtn), '导出按钮必须挂 @click（点了真导出·不再是死占位）');
  assert.ok(!/\sdisabled(?![:=])/.test(exportBtn), '导出按钮不得再写死布尔 disabled（转正后由 :disabled=exporting 动态控制·不是永久置灰）');
  // 有一个真导出函数：算段→取录像字节(fetch activeSrcUrl→blob)→调 studioTimelineExport
  assert.ok(/function\s+runExport\w*\s*\(|const\s+runExport\w*\s*=/.test(src), '必须有 runExport…() 落实导出（算段/取字节/调接口/收结果）');
  assert.ok(/runExport[\s\S]{0,700}timelineExportSegments\s*\(/.test(src), 'runExport 必须先用 timelineExportSegments 算出要导出的段');
  assert.ok(/fetch\(\s*activeSrcUrl\.value\s*\)[\s\S]{0,120}\.blob\(/.test(src), '必须 fetch(activeSrcUrl.value) 取回录像字节（blob）喂给导出（打开存档工程后能对新源生效）');
  assert.ok(/studioTimelineExport\s*\(/.test(src), '必须调 studioTimelineExport 真打后端导出');
  // 诚实注：空档不产黑场·画中画已接·小窗可拖动改位/缩放（仅旋转/透明度待接）——写在用户看得见处
  assert.ok(/空档|黑场/.test(src), '导出诚实注必须点明「空档不产黑场」（不夸大）');
  assert.ok(/画中画/.test(src), '导出诚实注必须点明已能「画中画」（叠加轨叠成小窗·端到端可达·不再谎称尚未接入）');
  assert.ok(/拖动改位|拖.{0,4}缩放|拖四角/.test(src), '导出诚实注必须点明画中画小窗已能「预览里拖动改位/拖四角缩放」（REQ 4e 已接通）');
  assert.ok(/旋转|透明度/.test(src), '导出诚实注必须如实标出仅剩「旋转/透明度」等更花的变换未接（边界不夸大）');
});

test('录屏创作·时间线·滑移素材入点 setClipInPoint（slip）：只改素材取哪一段·时间轴起点/时长纹丝不动·入点夹紧>=0·纯不可变', async () => {
  // 「滑移(slip)」＝换素材里取的那一段，但片段在时间轴上的位置(start)与长度(duration)一动不动。
  //   属性面板里精确键入「素材入点」就走它；与 trimClipStart 不同——trim 会连带改 start/duration，slip 只改 inPoint。
  //   入点下限0（不能露出素材开头之前·与 trimClipStart 的入点夹紧同口径）；必须纯不可变（撤销/重做靠整份回放）。
  const T = await import('../../frontend/src/utils/timeline.js');
  const mk = (clip: any) => { const r = T.addTrack(T.createProject(1920, 1080), 'video'); return T.addClip(r.project, r.trackId, clip); };
  const p = mk({ id: 'c', materialId: 'm', start: 2, duration: 3, inPoint: 1 });
  const s = T.setClipInPoint(p, 'c', 5).tracks[0].clips[0];
  assert.deepStrictEqual({ start: s.start, duration: s.duration, inPoint: s.inPoint }, { start: 2, duration: 3, inPoint: 5 }, 'slip：入点1→5·起点2/时长3纹丝不动（换素材里取的那一段·不动它在时间轴的位置与长度）');
  assert.strictEqual(T.setClipInPoint(p, 'c', -4).tracks[0].clips[0].inPoint, 0, '入点键入负数→夹到0（不能露出素材开头之前·与 trimClipStart 入点下限一致）');
  assert.strictEqual(p.tracks[0].clips[0].inPoint, 1, '★纯不可变：滑移后原项目入点仍是1（绝不就地改·撤销重做才能回放）');
  assert.strictEqual(T.setClipInPoint(p, 'nope', 3), p, '找不到片段→原样返回同一个项目引用（绝不抛）');
});

test('录屏创作·剪辑器属性面板精确数值编辑：起点/时长/素材入点可键入精确值·各走 commit 可撤销·复用 moveClip/trimClipEnd/setClipInPoint·变换仍诚实标注未接', () => {
  // Loop 7 把右侧「画面」属性面板从只读数字变成可精确键入：拖拽是粗调、键入是精调（专业剪辑器两者都要有）。
  //   起点→moveClip、时长→trimClipEnd(起点+新时长)、素材入点→setClipInPoint(slip)，三者都经统一 commit 落定→可撤销。
  //   诚实：本 Loop 只做「时间」三值的精确编辑；位置/缩放/旋转等画面变换仍未接，原诚实注必须保留（绝不摆假变换控件）。
  //   改前必红：当前这三行还是只读 <span>{{ …toFixed(2) }} 秒</span>，组件也没 import setClipInPoint、没有 applyStart/Duration/InPoint。
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 复用 slip 纯核（别在组件里另改 inPoint）
  assert.ok(/\bsetClipInPoint\b/.test(src), '素材入点精调必须复用 timeline 的 setClipInPoint（slip·纯函数）');
  assert.ok(/import\s+\{[\s\S]*?setClipInPoint[\s\S]*?\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(src), 'setClipInPoint 必须从 ../utils/timeline 导入（单一可信来源）');
  // 片段属性面板（se-props）必须有可键入的数字输入框（不再是只读文本）——面板已简化为「选中片段即显示其画面属性」，撤掉了 activeProp 占位页签（音频/变速/动画/调整 未接就不摆假页签，符合「不摆假控件」）
  const pane = (src.match(/class="se-props"[\s\S]*?<\/aside>/) || [''])[0];
  assert.ok(pane.length > 0, '必须能定位到「片段属性」面板（se-props·选中片段即显示起点/时长/入点）');
  assert.ok(/<input[^>]*type="number"/.test(pane), '「片段属性」面板必须有 type=number 的数字输入框（起点/时长/入点可精确键入·不再只读）');
  // 三个精调处理器：起点/时长/入点，各自复用对应纯核并经 commit 落定（可撤销）
  assert.ok(/function\s+applyStart\w*\s*\(|const\s+applyStart\w*\s*=/.test(src), '必须有 applyStart…() 落实「起点」精调');
  assert.ok(/function\s+applyDuration\w*\s*\(|const\s+applyDuration\w*\s*=/.test(src), '必须有 applyDuration…() 落实「时长」精调');
  assert.ok(/function\s+applyInPoint\w*\s*\(|const\s+applyInPoint\w*\s*=/.test(src), '必须有 applyInPoint…() 落实「素材入点」精调');
  assert.ok(/commit\w*\s*\([^)]*moveClip\s*\(/.test(src), '「起点」精调落定必须走 commit(moveClip(...))（可撤销·与拖拽同一出口）');
  assert.ok(/commit\w*\s*\([^)]*trimClipEnd\s*\(/.test(src), '「时长」精调落定必须走 commit(trimClipEnd(...))（改右端=改时长·起点入点不动）');
  assert.ok(/commit\w*\s*\([^)]*setClipInPoint\s*\(/.test(src), '「素材入点」精调落定必须走 commit(setClipInPoint(...))（slip·可撤销）');
  // 输入框改动经 @change 落定（键入完成/失焦才提交一次·不是每敲一位就进历史刷屏撤销栈）
  assert.ok(/@change\s*=\s*"[^"]*applyStart/.test(src), '「起点」输入必须经 @change 落定（键入完成才提交一次·不逐字刷历史）');
  assert.ok(/@change\s*=\s*"[^"]*applyDuration/.test(src), '「时长」输入必须经 @change 落定');
  assert.ok(/@change\s*=\s*"[^"]*applyInPoint/.test(src), '「素材入点」输入必须经 @change 落定');
  // 诚实：画面变换（位置/缩放/旋转）仍未接·原诚实注必须保留（绝不摆假控件）
  assert.ok(/关键帧动画|变换/.test(src), '必须保留「画面变换随关键帧动画接入」的诚实注（本 Loop 只做时间三值精调·绝不假装能改变换）');
});

test('录屏创作·时间线·剪辑点导航 clipEdges/prevEdge/nextEdge：所有片头片尾+0 点去重升序·跳到严格早/晚的最近剪辑点·两端不越界不回跳', async () => {
  // 精确剪辑要能「跳到上/下一个剪辑点」（片头/片尾）——正是在这些点上下刀。这三个纯函数给键盘 [ ] 提供落点。
  const T = await import('../../frontend/src/utils/timeline.js');
  const r = T.addTrack(T.createProject(1920, 1080), 'video');
  let p = r.project;
  p = T.addClip(p, r.trackId, { id: 'A', materialId: 'm', start: 0, duration: 4, inPoint: 0 });
  p = T.addClip(p, r.trackId, { id: 'B', materialId: 'm', start: 6, duration: 4, inPoint: 0 }); // 4~6 是空档
  assert.deepStrictEqual(T.clipEdges(p), [0, 4, 6, 10], '剪辑点＝0 与各片头片尾去重升序（0,4,6,10）');
  // prevEdge：严格早于 t 的最近剪辑点（落在点上不停在自己身上·不越过0）
  assert.strictEqual(T.prevEdge(p, 5), 4, 't=5→上一个剪辑点4');
  assert.strictEqual(T.prevEdge(p, 4), 0, 't=4（正落在剪辑点上）→严格更早的0（不停在自己身上）');
  assert.strictEqual(T.prevEdge(p, 0), 0, 't=0→已在最前·停在0（不越过时间轴起点）');
  // nextEdge：严格晚于 t 的最近剪辑点（内容之后原地不动·绝不回跳）
  assert.strictEqual(T.nextEdge(p, 5), 6, 't=5→下一个剪辑点6');
  assert.strictEqual(T.nextEdge(p, 6), 10, 't=6（正落在剪辑点上）→严格更晚的10');
  assert.strictEqual(T.nextEdge(p, 10), 10, 't=10→已在最后剪辑点·原地不动（不回跳）');
  assert.strictEqual(T.nextEdge(p, 99), 99, 't 在所有内容之后→原地不动（绝不回跳到某个更早的边界）');
  // 纯：查询不改原项目
  assert.strictEqual(p.tracks[0].clips.length, 2, '★纯查询：导航函数绝不改原项目');
});

test('录屏创作·剪辑器精确导航：空格播放/暂停·方向键微调播放头·Home/End 到头尾·[ ] 跳相邻剪辑点·时间码可键入精确跳转（输入框内绝不劫持快捷键）', () => {
  // Loop 8 承接 Loop 7 的「精确」主题：精确编辑（键入数值）之外，再补「精确定位播放头」——专业剪辑的基本功。
  //   键盘：空格=播放/暂停、←/→=微调一帧(Shift=1秒)、Home/End=头/尾、[ / ]=跳上/下一个剪辑点；时间码可直接键入秒数跳转。
  //   铁律：焦点在 INPUT/TEXTAREA（比如属性面板数值框）时绝不劫持这些键，否则在框里敲空格/方向键会乱跳。
  //   改前必红：当前 onKey 只有撤销/重做/删除，没有空格/方向键/Home/End/[ ]；时间码还是只读 <span>。
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  // 复用剪辑点导航纯核
  assert.ok(/\bprevEdge\b/.test(src) && /\bnextEdge\b/.test(src), '跳相邻剪辑点必须复用 timeline 的 prevEdge/nextEdge（纯函数·单一可信来源）');
  assert.ok(/import\s+\{[\s\S]*?prevEdge[\s\S]*?nextEdge[\s\S]*?\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(src), 'prevEdge/nextEdge 必须从 ../utils/timeline 导入');
  const onKey = (src.match(/function onKey[\s\S]*?\n}/) || [''])[0];
  assert.ok(onKey.length > 0, '必须有键盘处理器 onKey');
  assert.ok(/e\.code === 'Space'|e\.key === ' '/.test(onKey), '空格必须切换播放/暂停');
  assert.ok(/togglePlay\s*\(/.test(onKey), '空格走 togglePlay（复用现有播放逻辑·不另起一套）');
  assert.ok(/ArrowLeft/.test(onKey) && /ArrowRight/.test(onKey), '左右方向键必须微调播放头（Shift 粗调）');
  assert.ok(/'Home'/.test(onKey) && /'End'/.test(onKey), 'Home/End 必须跳到时间线头/尾');
  assert.ok(/prevEdge\s*\(/.test(onKey) && /nextEdge\s*\(/.test(onKey), '[ ] 必须跳上/下一个剪辑点');
  assert.ok(/'INPUT'|'TEXTAREA'/.test(onKey), 'onKey 必须判断聚焦是否在 INPUT/TEXTAREA·在输入框里就不劫持导航键（否则数值框里敲空格/方向键会乱跳）');
  // 统一跳播放头 + 时间码可键入精确跳转
  assert.ok(/function\s+seekTo\w*\s*\(|const\s+seekTo\w*\s*=/.test(src), '必须有 seekTo…() 统一跳播放头（夹紧>=0＋定格预览）');
  assert.ok(/function\s+applySeek\w*\s*\(|const\s+applySeek\w*\s*=/.test(src), '必须有 applySeek…() 落实时间码键入跳转');
  assert.ok(/@change\s*=\s*"[^"]*applySeek/.test(src), '时间码输入必须经 @change 键入精确跳转（回车/失焦才跳一次）');
  assert.ok(/se-time-input/.test(src), '播放条时间码必须是可键入输入框 se-time-input（当前播放头秒数·不再只读）');
});

test('录屏创作·根治「进入剪辑器无法播放刚录的视频」：时长不明也必建首帧片段（探末尾催真实时长·prime）·播放键绝不静默失灵', async () => {
  // 真机 BUG（用户 2026-07-14）：进入剪辑器无法播放刚录的视频。用 Playwright 忠实录制「真 MediaRecorder blob」当场复现证实根因：
  //   MediaRecorder 产出的 WebM duration 报 Infinity；剪辑器 onPreviewMeta 原来只在「时长>0」才 buildProject，
  //   一旦拿不到正时长（录制器口径 recElapsedMs 没给、视频又自报 Infinity），就没有 clip → togglePlay 里 sourceTimeAt 落空直接 return → 播放键静默没反应。
  //   根治：拿不到正时长时先「探末尾催出真实时长」（把 currentTime 探到超大值→浏览器读到文件末尾→durationchange 派发真实时长→回 0），再 buildProject，
  //         保证永远有 clip、永远能播。（真实 blob 上实测：seek/催时长都成功——ffmpeg 管道造的样本不忠实，才误导成「webm 不可 seek」。）
  //         这同一修复也是「打开本机视频文件」能进剪辑器就播的前提（文件没有录制器时长口径）。
  //   改前必红：resolveClipDuration/needDurationPriming 尚不存在；onPreviewMeta 里没有 durationchange 催时长、时长≤0 就放弃建 clip。
  const T = await import('../../frontend/src/utils/timeline.js');
  // resolveClipDuration：外部真实时长 > 视频自报有限时长 > 催出的时长 > 0（都拿不到就 0·诚实不虚构）
  assert.strictEqual(T.resolveClipDuration(2.982, Infinity, 0), 2.982, '外部录制器时长优先');
  assert.strictEqual(T.resolveClipDuration(0, 5, 0), 5, '外部没给→用视频自报的有限时长');
  assert.strictEqual(T.resolveClipDuration(0, Infinity, 2.982), 2.982, '外部没给·视频自报 Infinity→用催出的时长');
  assert.strictEqual(T.resolveClipDuration(0, Infinity, 0), 0, '都拿不到→0（无法确定就不虚构时长）');
  assert.strictEqual(T.resolveClipDuration(0, NaN, 0), 0, 'NaN 不当有效时长');
  assert.strictEqual(T.resolveClipDuration(-1, -2, -3), 0, '负值一律无效→0');
  // needDurationPriming：只有「外部没给 且 视频自报非有限正数」才需要催时长
  assert.strictEqual(T.needDurationPriming(2.982, Infinity), false, '外部已给正时长→不必催');
  assert.strictEqual(T.needDurationPriming(0, 5), false, '视频自报有限正时长→不必催');
  assert.strictEqual(T.needDurationPriming(0, Infinity), true, '外部没给·视频 Infinity→必须催（正是 MediaRecorder 录像的常态）');
  assert.strictEqual(T.needDurationPriming(0, 0), true, '外部没给·视频还没算出时长→催');
  assert.strictEqual(T.needDurationPriming(0, NaN), true, 'NaN→催');
  // 源码门禁：剪辑器真复用这套纯核 + 真有「探末尾催时长」的实现 + onPreviewMeta 催到时长后一定 buildProject
  const src = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/resolveClipDuration/.test(src) && /needDurationPriming/.test(src), '必须复用 timeline 的 resolveClipDuration/needDurationPriming（单一可信来源）');
  assert.ok(/import\s+\{[\s\S]*?(resolveClipDuration|needDurationPriming)[\s\S]*?\}\s+from\s+['"]\.\.\/utils\/timeline['"]/.test(src), '这两个纯函数必须从 ../utils/timeline 导入');
  assert.ok(/durationchange/.test(src), '催时长必须监听 durationchange（探末尾后浏览器算出真实时长即派发·实测比等 onseeked 可靠）');
  assert.ok(/1e101|1e100|1e10|9e9|Number\.MAX/.test(src), '催时长必须把 currentTime 探到一个超大值→逼浏览器读到文件末尾');
  const meta = (src.match(/function onPreviewMeta[\s\S]*?\n}/) || [''])[0];
  assert.ok(meta.length > 0, '必须有 onPreviewMeta');
  assert.ok(/needDurationPriming|prime/i.test(meta), 'onPreviewMeta 必须在时长不明时催时长（prime），而不是直接放弃建 clip');
  assert.ok(/buildProject/.test(meta), 'onPreviewMeta 必须在催到时长后 buildProject——保证永远有 clip、播放键不再静默失灵');
  // 同一 BUG 家族续修（用户 2026-07-16 真机）：录像时长靠「催末尾」探出（props.videoDuration=0）时，activeSrcDur 一直是 0，
  //   → 素材库时长显 0:00、且「一键智能剪辑」就绪判断 `!(activeSrcDur>0)` 误判「缺少视频或时长」而拒跑（画面明明在、时间线也有 27s 片段）。
  //   根治：buildProject 建完 clip-0（整段铺满源录像·入点0/时长全长）后，若 activeSrcDur 尚非正数，就用这段真实时长补齐——
  //         源录像总时长的单一可信来源就此对齐，智能剪辑不再误判。改前必红：buildProject 里没有回写 activeSrcDur。
  const build = (src.match(/function buildProject[\s\S]*?\n}/) || [''])[0];
  assert.ok(build.length > 0, '必须有 buildProject');
  assert.ok(/activeSrcDur\.value\s*=/.test(build), 'buildProject 必须回写 activeSrcDur——否则催出的时长补不进源时长，智能剪辑会误判「缺少时长」而拒跑（真机 BUG）');
});

test('录屏创作·新增「打开视频文件」：直接打开并编辑本机已有视频（选文件→对象URL→进剪辑器·时长自探）·剪辑器源与录制结果解耦', () => {
  // 用户 2026-07-14：在「开始录制」旁边加一个「打开视频文件」，能直接打开并编辑之前录制好的本机视频。
  //   本机文件没有「录制器时长口径」（recElapsedMs），故时长/尺寸都传 0，让剪辑器 onPreviewMeta 自探真实时长/像素——
  //   正是 Loop 9「时长不明也必建 clip（探末尾催时长）」这一修复让打开的文件进来就能播。
  //   剪辑器源与「录制结果」解耦：录制走 recUrl、打开文件走对象 URL，二者经同一个 editorUrl 入口进剪辑器，互不污染。
  //   改前必红：StudioPanel.vue 尚无「打开视频文件」按钮、无 <input type=file>、无 onPickVideoFile；剪辑器还直接绑 recUrl。
  const src = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // 1) 「开始录制」旁边真有一个「打开视频文件」入口 + 一个只收视频的文件选择框
  assert.ok(/打开视频文件/.test(src), '必须有「打开视频文件」按钮（在开始录制旁）');
  assert.ok(/type="file"/.test(src), '必须有 <input type="file"> 让用户挑本机视频');
  assert.ok(/accept="video\//.test(src), '文件选择只收视频（accept="video/*"）');
  // 2) 选中文件的处理：生成对象 URL 并直接进剪辑器
  assert.ok(/function onPickVideoFile/.test(src), '必须有 onPickVideoFile 处理选文件');
  const pick = (src.match(/function onPickVideoFile[\s\S]*?\n}/) || [''])[0];
  assert.ok(pick.length > 0, '必须能取到 onPickVideoFile 函数体');
  assert.ok(/createObjectURL/.test(pick), 'onPickVideoFile 必须把选中的文件转成对象 URL 喂给剪辑器');
  assert.ok(/editorOpen\.value\s*=\s*true/.test(pick), 'onPickVideoFile 选完必须直接进剪辑器');
  assert.ok(/input\.value\s*=\s*''/.test(pick) || /input\.value\s*=\s*""/.test(pick), '选完复位 input.value：同一个文件再选一次也能触发 change');
  // 3) 剪辑器源与「录制结果」解耦：打开文件走独立的 editorUrl/时长/尺寸（都传 0→剪辑器自探）
  const el = (src.match(/<StudioEditor[\s\S]*?\/>/) || [''])[0];
  assert.ok(el.length > 0, '必须能取到 <StudioEditor> 元素');
  assert.ok(/:video-url="editorUrl"/.test(el), '剪辑器必须绑到解耦后的 editorUrl（录制/打开文件共用一个入口，源不同）');
  assert.ok(/:video-duration="editorDurSec"/.test(el), '剪辑器时长绑到 editorDurSec（打开文件传 0·让剪辑器自探真实时长）');
  // 4) 进入剪辑器（录制那条路）也必须走同一 editorUrl（把 recUrl/时长灌进去），不再各绑各的
  assert.ok(/editorUrl\.value\s*=\s*recUrl\.value/.test(src), '「进入剪辑器」必须把录像 recUrl 灌进 editorUrl（录制路仍照旧能编辑）');
});

test('录屏创作·录制选项改版：3 秒倒数默认化（去勾选框）＋新增「启用系统音频」勾选（默认勾选）＋getDisplayMedia 约束提示', async () => {
  // 用户 2026-07-14：①开录前 3 秒倒数改成默认就做、不必勾选（去掉那个勾选框）；②把腾出的位置换成「启用系统音频（录制电脑屏幕的声音）」默认勾选；
  //   ③浏览器共享选择器里「整个屏幕」默认选中；④尽量把 OwlAgent 自己这个标签页从可选里排除。
  //   诚实边界（写进产品说明·也如实汇报）：共享选择器是浏览器自绘的原生界面——网页只能给「提示」(displaySurface/systemAudio/selfBrowserSurface)，
  //   无法重排/删除它的选项卡（整个屏幕/窗口/标签页），也无法在请求系统声音时删掉浏览器自带的「共享系统声音」勾选。
  //   改前必红：recprefs 尚无 sysAudio（还是 countdown）；面板还有倒数勾选框、getDisplayMedia 还是 { video:{frameRate}, audio:true } 没有任何约束提示。
  const { parseRecPrefs, serializeRecPrefs, DEFAULT_REC_PREFS } = await import('../../frontend/src/utils/recprefs.js');
  // 出厂默认换成 { mic, cam, sysAudio }：倒数不再是「选项」（永远开），系统音频默认开
  assert.deepStrictEqual(DEFAULT_REC_PREFS, { mic: true, cam: false, sysAudio: true }, '出厂默认＝麦克风开·摄像头关·系统音频开（倒数已非选项·永远开）');
  assert.ok(!('countdown' in DEFAULT_REC_PREFS), '倒数已是恒定行为·不再作为可存偏好（别留死配置）');
  const round = serializeRecPrefs({ mic: false, cam: true, sysAudio: false } as any);
  assert.deepStrictEqual(parseRecPrefs(round), { mic: false, cam: true, sysAudio: false }, 'sysAudio 原样存回读回');
  // 向后兼容：旧存档只有 countdown、没有 sysAudio → sysAudio 回落默认 true（绝不因升级丢了系统音频这项）
  assert.deepStrictEqual(parseRecPrefs('{"mic":true,"cam":false,"countdown":false}'), { mic: true, cam: false, sysAudio: true }, '旧存档没 sysAudio→回落默认开·忽略已废的 countdown');
  assert.ok(!/countdown/.test(serializeRecPrefs(DEFAULT_REC_PREFS)), '序列化不再写 countdown（死键不落盘）');

  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ① 倒数默认化：recCountdown 这个可勾选状态整个删掉，但开录前仍无条件 runCountdown(3)
  assert.ok(!/recCountdown/.test(panelSrc), '倒数勾选状态 recCountdown 必须彻底删除（不再是选项）');
  assert.ok(/await\s+runCountdown\(\s*3\s*\)/.test(panelSrc), '开录前仍必须 3 秒倒数（现在无条件执行·默认就做）');
  // ② 新增「启用系统音频」勾选，绑到 recSysAudio，默认取 recPrefs.sysAudio
  assert.ok(/启用系统音频/.test(panelSrc), '必须有「启用系统音频（录制电脑屏幕的声音）」勾选');
  assert.ok(/v-model="recSysAudio"/.test(panelSrc), '系统音频勾选必须绑 recSysAudio');
  assert.ok(/const\s+recSysAudio\s*=\s*ref\(\s*recPrefs\.sysAudio\s*\)/.test(panelSrc), 'recSysAudio 必须从记住的 recPrefs.sysAudio 初始化');
  assert.ok(/watch\s*\(\s*\[\s*recMic\s*,\s*recCam\s*,\s*recSysAudio/.test(panelSrc), 'watch 三项里必须把 recSysAudio 换进来随手保存');
  // ③④ getDisplayMedia 约束提示：整个屏幕默认选中·系统音频按勾选决定·排除自身标签页
  assert.ok(/displaySurface:\s*'monitor'/.test(panelSrc), "getDisplayMedia 必须提示 displaySurface:'monitor'（整个屏幕默认选中）");
  assert.ok(/systemAudio:\s*recSysAudio\.value\s*\?\s*'include'\s*:\s*'exclude'/.test(panelSrc), "系统音频必须按勾选 include/exclude（不勾就把浏览器自带的共享声音勾选也去掉）");
  assert.ok(/audio:\s*recSysAudio\.value/.test(panelSrc), '只有勾了系统音频才向 getDisplayMedia 请求系统声音（麦克风是另一路·互不影响）');
  assert.ok(/selfBrowserSurface:\s*'exclude'/.test(panelSrc), "必须 selfBrowserSurface:'exclude'（别把 OwlAgent 自己这个标签页列进可选）");
  // 诚实边界仍由上面这几条「给浏览器的约束」如实兜住（默认整个屏幕·排除自身标签页·系统声音按勾选），产品从不假装能控制那个弹窗。
  //   原先另有两段文字向用户预先解释「共享选择器是浏览器自带的界面」；用户 2026-07-16 要「页面清爽」把这两段说明删了——
  //   删掉解释文字不产生任何虚假宣称（点录制时弹出的本就是浏览器自绘的原生弹窗、一眼可辨），故此处不再断言那段文字存在。
});

test('录屏创作·记住录制选项：没存过→出厂默认·存过→按存的来·坏数据逐项回落·只认三项布尔（别让人每次重勾）', async () => {
  // 为什么要记住：录教程的人每次都要同样的麦克风/摄像头/系统音频设置，每次重勾就是「让用户当测试员」的摩擦。
  //   纯函数 parseRecPrefs/serializeRecPrefs 负责「读回/存下」，脏数据一律逐项回落默认、绝不被带偏、绝不抛。（倒数已非选项·永远开·不持久化）
  const { parseRecPrefs, serializeRecPrefs, DEFAULT_REC_PREFS } = await import('../../frontend/src/utils/recprefs.js');
  assert.deepStrictEqual(DEFAULT_REC_PREFS, { mic: true, cam: false, sysAudio: true }, '出厂默认＝麦克风开·摄像头关·系统音频开');
  assert.deepStrictEqual(parseRecPrefs(null), DEFAULT_REC_PREFS, '没存过（null）→出厂默认');
  assert.deepStrictEqual(parseRecPrefs(''), DEFAULT_REC_PREFS, '空串→默认');
  assert.deepStrictEqual(parseRecPrefs('not json'), DEFAULT_REC_PREFS, '坏 JSON→默认（绝不抛）');
  const round = serializeRecPrefs({ mic: false, cam: true, sysAudio: false });
  assert.deepStrictEqual(parseRecPrefs(round), { mic: false, cam: true, sysAudio: false }, '存过→原样读回（记住用户的选择）');
  assert.deepStrictEqual(parseRecPrefs('{"mic":"yes","cam":1,"sysAudio":null}'), DEFAULT_REC_PREFS, '非布尔脏值→逐项回落默认（不被带偏）');
  assert.deepStrictEqual(parseRecPrefs('{"mic":false}'), { mic: false, cam: false, sysAudio: true }, '只存了一项→那项按存的·其余回默认');
  // 存下来的绝不掺别的键（只三项布尔·连已废的 countdown 也不写）
  assert.deepStrictEqual(JSON.parse(serializeRecPrefs({ mic: true, cam: false, sysAudio: true, junk: 1 } as any)), { mic: true, cam: false, sysAudio: true }, '序列化只留三项布尔，绝不塞别的');

  // 源码门禁：面板初始化真的读回、改动真的写回 localStorage，否则等于没记住
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/parseRecPrefs/.test(panelSrc), '面板初始化必须用 parseRecPrefs 读回上次的录制选项');
  assert.ok(/serializeRecPrefs/.test(panelSrc), '面板改动录制选项必须 serializeRecPrefs 写回（记住）');
  assert.ok(/localStorage/.test(panelSrc), '必须落 localStorage 持久化');
  assert.ok(/watch\s*\(\s*\[\s*recMic\s*,\s*recCam\s*,\s*recSysAudio/.test(panelSrc), '必须 watch 三项变化随手保存（否则改了不落盘）');
});

test('录屏创作·录制时实时显示已录大小：边录边把每块字节累加成 MB 上屏（长录也心里有数、不用等停止）', () => {
  // 为什么：录长教程时只有秒表、不知道文件多大；MediaRecorder 每秒切一块(ondataavailable)，把块大小累加就能边录边报 MB。
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ondataavailable 既攒块也把 size 累加进实时大小（不是只在停止后才用 blob.size 算一次）
  assert.ok(/recLiveBytes/.test(panelSrc), '必须有 recLiveBytes 累加已录字节（边录边算）');
  assert.ok(/ondataavailable[\s\S]{0,240}recLiveBytes\s*\+=/.test(panelSrc), 'ondataavailable 里必须把每块 ev.data.size 累加进 recLiveBytes（真实时·不是估算）');
  assert.ok(/recLiveMB/.test(panelSrc), '必须有 recLiveMB 供录制行显示实时大小');
  // 开录/清空必须归零，别把上一段的大小接着显示
  assert.ok(/recLiveBytes\s*=\s*0/.test(panelSrc), '开录/清空必须把 recLiveBytes 归零（不接续上一段）');
  // 录制中那一行（recrow recording）必须把实时大小显示出来（下界取其后紧接的「我的录像」库，不依赖已删的说明段）
  const iRow = panelSrc.indexOf('recrow recording');
  const iLib = panelSrc.indexOf('class="reclib"');
  assert.ok(iRow > 0 && iLib > iRow, '定位到录制行与其后的「我的录像」库');
  assert.ok(/recLiveMB/.test(panelSrc.slice(iRow, iLib)), '录制中的那一行必须显示 recLiveMB（正在录制 · 时长 · 已录 MB）');
});

test('录屏创作·录像下载名带时间戳：多次录制/多段成片各自不同名，不再都叫「屏幕录制.webm」互相覆盖', async () => {
  // 为什么：原来录像/成片都是固定名，下载多段会同名覆盖、也不好按时间找；给文件名追加 -YYYYMMDD-HHMMSS 既防撞又便于排序。
  const { recDownloadName } = await import('../../frontend/src/utils/recname.js');
  const at = new Date(2026, 6, 14, 15, 30, 12); // 2026-07-14 15:30:12（月份 0 基，6＝七月）
  assert.equal(recDownloadName('屏幕录制', 'webm', at), '屏幕录制-20260714-153012.webm', '标题+时间戳+扩展名，个位数补零');
  assert.equal(recDownloadName('屏幕录制-已剪', 'mp4', at), '屏幕录制-已剪-20260714-153012.mp4', '成片同款命名');
  assert.equal(recDownloadName('a/b:c*?"<>|d', 'webm', at), 'abcd-20260714-153012.webm', '非法文件名字符全部剔除');
  assert.equal(recDownloadName('', 'webm', at), '屏幕录制-20260714-153012.webm', '空标题回落「屏幕录制」');
  assert.equal(recDownloadName('片子', '.MP4', at), '片子-20260714-153012.mp4', '扩展名去点号、转小写');
  assert.equal(recDownloadName('片子', '', at), '片子-20260714-153012.webm', '没给扩展名回落 webm');
  // 不同时刻→不同名（防覆盖的根本目的）
  assert.notEqual(recDownloadName('屏幕录制', 'webm', new Date(2026, 6, 14, 15, 30, 12)), recDownloadName('屏幕录制', 'webm', new Date(2026, 6, 14, 15, 30, 13)), '差一秒也是不同文件名');
  // 说明：随录屏页精简，刚录结果预览块退役、下载统一并进「我的录像」（按已保存文件名 rec.name 下载，天然带时间戳、不撞名）；
  //   recDownloadName 作为纯函数保留在 utils/recname（可复用、单测在此守住行为），面板不再单独挂一处「下载录像」。
});

test('录屏创作·录制状态写进浏览器标签标题：后台标签页也能一眼看到「在录/已暂停+已录多久」', async () => {
  // 为什么：录屏时你正对着「别的窗口」录，OwlAgent 这个标签在后台；把「● 02:15 录制中」写进标签标题，
  // 切走了也能从标签栏/任务栏一眼确认还在录、录了多久。停了/离开面板则还原原标题，不留残迹。
  const { recTabTitle } = await import('../../frontend/src/utils/rectitle.js');
  assert.equal(recTabTitle(true, false, '02:15', 'OwlAgent'), '● 02:15 录制中', '录制中：红点＋时钟＋录制中');
  assert.equal(recTabTitle(true, true, '02:15', 'OwlAgent'), '⏸ 02:15 已暂停', '暂停：暂停符＋时钟＋已暂停');
  assert.equal(recTabTitle(false, false, '00:00', 'OwlAgent'), 'OwlAgent', '空闲：还原原标题');
  assert.equal(recTabTitle(false, true, '02:15', '我的标题'), '我的标题', '没在录就一律还原，忽略暂停/时钟');
  assert.equal(recTabTitle(false, false, '', ''), 'OwlAgent', '原标题空→回落 OwlAgent');
  assert.equal(recTabTitle(true, false, '', 'OwlAgent'), '● 录制中', '时钟空也不留多余空格');

  // 源码门禁：面板监听录制状态实时改 document.title，卸载/停止还原
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/recTabTitle/.test(panelSrc), '面板必须用 recTabTitle 组装标签标题');
  assert.ok(/document\.title\s*=\s*recTabTitle/.test(panelSrc), '把标题写进 document.title');
  assert.ok(/watch\s*\(\s*\[\s*recording\s*,\s*recPaused\s*,\s*recElapsedMs/.test(panelSrc), '监听录制状态＋时钟变化实时改标题');
  assert.ok(/document\.title\s*=\s*originalTitle/.test(panelSrc), '卸载时还原原标题，不留残迹');
});

test('录屏创作·录制中拦截关闭/刷新：正录着误关标签或按刷新，浏览器先弹「离开会丢失录像」，停止/离开面板后放行', async () => {
  // 为什么：录像边录边攒在内存 recChunks 里，还没「停止」就误触 Ctrl+W / F5 会整段丢失；录制期间挂 onbeforeunload 让浏览器先拦一道，
  // 停止或离开面板再摘掉守卫，绝不长期霸占 onbeforeunload 影响正常关闭。
  // T172：守卫本体已收进 utils/unloadGuard 唯一登记处（剪辑器脏态也要拦一道，两家再各自赋 onbeforeunload 会互相顶掉），
  //   闸口随之从「面板里的字面量」改盯「登记处 + 面板调用点」——口径不降反升（多钉了「绝不顶掉别人那只」）。
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const guardSrc = fs.readFileSync(new URL('../../frontend/src/utils/unloadGuard.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/function guard/.test(guardSrc), '登记处应定义唯一一只 guard 守卫');
  assert.ok(/function guard[\s\S]{0,220}preventDefault\(\)[\s\S]{0,120}returnValue\s*=/.test(guardSrc), '守卫要 preventDefault 并置 returnValue，浏览器才会真弹确认');
  assert.ok(/window\.onbeforeunload = guard/.test(guardSrc), '有人登记就把守卫挂到 window.onbeforeunload');
  assert.ok(/if \(holders\.size/.test(guardSrc), '还有别人登记着就绝不摘——录制守卫不许被剪辑器那只顶掉/摘掉（T172）');
  assert.ok(/window\.onbeforeunload === mounted/.test(guardSrc), '只摘自己挂的那只，绝不霸占/清掉别人的 onbeforeunload');
  assert.ok(/watch\s*\(\s*recording\s*,/.test(panelSrc), '随 recording 变化挂上/摘掉守卫');
  assert.ok(/acquireUnloadGuard\('studio-recording'\)/.test(panelSrc), '录制中登记「不能悄悄离开」这条理由');
  assert.ok(/releaseUnloadGuard\('studio-recording'\)/.test(panelSrc), '停止录制/离开面板注销这条理由');
  assert.ok(!/window\.onbeforeunload\s*=/.test(panelSrc), '面板不许再直接赋 onbeforeunload（会顶掉别人的守卫），一律走登记处');
});

test('录屏创作·录制中标签图标变红点：标签一多标题被挤没，只剩 16px 图标也能认出「这个标签在录」', async () => {
  // 为什么：标签栏挤满时标题几乎看不见，但 favicon 一直在；录制时把图标换成红点（Loom/Meet/Zoom 通用信号），
  // 一眼认出正在录的那个标签；停止/离开面板换回原图标，不留残迹。
  const { recFaviconHref } = await import('../../frontend/src/utils/recfavicon.js');
  const rec = recFaviconHref(true, '/favicon.png');
  assert.ok(rec.startsWith('data:image/svg+xml,'), '录制中→内联 SVG data URI（不依赖额外静态资源）');
  const svg = decodeURIComponent(rec.slice('data:image/svg+xml,'.length));
  assert.ok(/<circle[^>]*fill="#e5484d"/.test(svg), '图标是个红色实心圆点');
  assert.equal(recFaviconHref(false, '/favicon.png'), '/favicon.png', '未录制→还原原图标 href');
  assert.equal(recFaviconHref(false, ''), '', '原图标 href 空也不报错');

  // 源码门禁：面板定位 <link rel=icon>，随录制状态切换 href，卸载还原
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/recFaviconHref/.test(panelSrc), '面板用 recFaviconHref 组装标签图标');
  assert.ok(/link\[rel~="icon"\]/.test(panelSrc), '定位 <link rel=icon> 图标元素');
  assert.ok(/setAttribute\('href',\s*recFaviconHref/.test(panelSrc), '录制状态变化时切换图标 href');
  assert.ok(/setAttribute\('href',\s*originalFavicon\)/.test(panelSrc), '卸载时还原原图标，不留残迹');
});

test('录屏创作·没录到声音就提醒：麦克风没开、共享也没带音频→这段是哑的就在剪辑器里如实提醒，别让人上传后才发现白录', async () => {
  // 为什么：录讲解最怕录完是哑的——上传后才发现白录一场。录制流里一个音频轨都没有时如实记 recHadAudio=false，
  // 录完自动进剪辑器时把这口径带过去（editorHadAudio），剪辑器只在「确定没声」时给一句温和提示、引导下次开麦克风/系统音频。
  //   （随录屏页精简，刚录结果预览块退役，这句提醒统一由剪辑器承载，不再在结果块里重挂一处。）
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/const recHadAudio = ref\(false\)/.test(panelSrc), '有 recHadAudio 记录本次录制是否含音频轨');
  assert.ok(/recHadAudio\.value = !!audioTrack/.test(panelSrc), '按录制流里是否真有音频轨来定 recHadAudio（不是凭勾选猜）');
  assert.ok(/recHadAudio\.value = false/.test(panelSrc), 'clearRecording 重置 recHadAudio，不把上段状态带给下一段');
  assert.ok(/editorHadAudio\.value = recHadAudio\.value/.test(panelSrc), '录完进剪辑器时把「这段有没有声音」如实带进去（editorHadAudio ← recHadAudio）');
  assert.ok(/:has-audio="editorHadAudio"/.test(panelSrc), '剪辑器必须收到这段的有声/无声口径（:has-audio）');
  // 提醒文案现在由剪辑器承载：只在「整段真没声」(showNoAudioWarning) 时显示——底轨没声但摄像头轨有讲解就不弹（双轨录制常态），本机文件音轨未知(undefined)也绝不瞎报无声。
  const editorSrc = readStudioEditorSrc().replace(/\r\n/g, '\n');
  assert.ok(/v-if="showNoAudioWarning"/.test(editorSrc), '剪辑器只在整段真没声时才显示「没录到声音」提示（未知绝不瞎报·底轨没声但摄像头轨有声也不弹）');
  assert.ok(/const showNoAudioWarning = computed\(\(\) => activeHasAudio\.value === false && props\.cameraHasAudio !== true\)/.test(editorSrc), 'showNoAudioWarning＝底轨确定没声 且 摄像头轨没有确认有声（双轨录制讲解在摄像头轨时绝不误报整段无声）');
  assert.ok(/没录到声音|没有声音/.test(editorSrc), '剪辑器提示文案说清这段是哑的、并给下次怎么做');
});

test('录屏创作·录制中确认录的是哪块：实时标出「整个屏幕 / 某个窗口 / 某个标签页」，选错了当场发现、别录满十分钟才知道抓错了', async () => {
  // 为什么：浏览器共享弹窗里「整个屏幕」和「某个窗口」挨得很近、极易点错；Loom/OBS 都会回显所选来源。
  // 从屏幕轨的 getSettings().displaySurface 读真实来源，映射成人话显示在正在录制那一行；读不到（浏览器不给）就不显示。
  const { recSurfaceLabel } = await import('../../frontend/src/utils/recsurface.js');
  assert.equal(recSurfaceLabel('monitor'), '整个屏幕', 'monitor→整个屏幕');
  assert.equal(recSurfaceLabel('window'), '某个窗口', 'window→某个窗口');
  assert.equal(recSurfaceLabel('browser'), '某个标签页', 'browser→某个标签页');
  assert.equal(recSurfaceLabel(''), '', '拿不到来源→空串（不显示、绝不瞎标）');
  assert.equal(recSurfaceLabel('whatever'), '', '未知来源→空串（不硬编一个错的）');

  // 源码门禁：面板从屏幕轨读 displaySurface，映射后显示在正在录制行，clear 时重置
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/const recSurface = ref\(''\)/.test(panelSrc), '有 recSurface 存录制来源文案');
  assert.ok(/recSurfaceLabel/.test(panelSrc), '面板用 recSurfaceLabel 把 displaySurface 映射成人话');
  assert.ok(/displaySurface/.test(panelSrc), '从屏幕轨的 getSettings().displaySurface 读真实来源');
  assert.ok(/\{\{ \$ui\(recSurface\) \}\}/.test(panelSrc), '正在录制那一行显示 recSurface');
  assert.ok(/v-if="recSurface"/.test(panelSrc), '读不到来源就不显示，绝不瞎标');
  assert.ok(/recSurface\.value = ''/.test(panelSrc), 'clearRecording 重置 recSurface，不把上段来源带给下一段');
});

test('录屏创作·结果页「彻底退役」（Option A）：录完自动进剪辑器，录像只在「我的录像」里出现一处（回看/进剪辑器/下载/删除），不再单独挂一份重复的「刚录预览」块；所有加工（含转成 MP4 / 自动剪掉停顿）全部迁进新版剪辑器、面板不再重复挂', () => {
  // 为什么：用户 2026-07-15 拍板 Option A「彻底退役」——录完只走「进剪辑器精修」这条主线；
  //   2026-07-16 又指出「刚录结果预览」块和下面的「我的录像」重复、没必要保留，遂删掉那一份，录像统一在「我的录像」里回看/进剪辑器/下载/删除（出现一处）。
  //   GIF/提取音频/裁剪/变速/截封面/压缩/概览图/去声/淡入淡出/降噪/统一音量/去黑边/转竖屏/进度条/美化/定格/来回循环/锐化/一键字幕，
  //   连同转成 MP4(runTranscode) / 自动剪掉停顿(runAutocut)，共 21 个加工能力全在新版剪辑器（StudioEditor）里，结果页再挂一份就是
  //   「同一逻辑两处维护」、还堆成一面按钮墙。退役后录屏页回到最干净的主线：录完 → 自动进剪辑器精修；想回看历史去「我的录像」。任一退役工具回潮当场红灯。
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // —— 必须保留的主线入口（删过头＝把还要用的也砍了，同样红灯）——
  assert.ok(/function enterEditor/.test(panelSrc), '必须保留「进入剪辑器」入口（enterEditor·录完自动进）');
  // 「我的录像」是录像唯一落点：回看 + 进剪辑器 + 下载 + 删除，四件齐全
  assert.ok(/class="reclib"/.test(panelSrc) && /我的录像/.test(panelSrc), '必须保留「我的录像」库这一处录像落点');
  assert.ok(/editRecording\(/.test(panelSrc), '「我的录像」每段必须能进剪辑器（editRecording）');
  assert.ok(/:download="rec\.name"/.test(panelSrc), '「我的录像」每段必须能下载（按已保存文件名 rec.name）');
  assert.ok(/removeRecording\(/.test(panelSrc), '「我的录像」每段必须能删除（removeRecording）');

  // —— 重复的「刚录结果预览」块必须已删（与「我的录像」重复）：它是唯一以 v-if="recUrl" 起头的结果块，
  //    封面/海报/字幕的结果块各用 v-if="coverImg"/"posterImg"/"subtitle"，不受影响 ——
  assert.ok(!/v-if="recUrl"/.test(panelSrc), '重复的「刚录结果预览」块（v-if="recUrl"）必须已删——录像统一在「我的录像」里出现一处');
  assert.ok(!/recVideoEl/.test(panelSrc) && !/recDlName/.test(panelSrc), '随预览块退役，其专用引用 recVideoEl / 下载名 recDlName 不应残留');

  // —— 已迁进剪辑器、结果页不得再挂的 21 个一键工具 handler（任一回潮＝同一逻辑两处维护）——
  const retired = [
    'runGif', 'runExtractAudio', 'runTrim', 'runSpeed', 'runGrabFrame', 'runCompress',
    'runStoryboard', 'runMute', 'runFade', 'runDenoise', 'runLoudnorm', 'runAutocrop',
    'runVertical', 'runProgress', 'runBeautify', 'runFreeze', 'runBoomerang', 'runSharpen',
    'runAutoSubtitle', 'runTranscode', 'runAutocut',
  ];
  for (const fn of retired) {
    assert.ok(!new RegExp('function ' + fn + '\\b').test(panelSrc), '结果页不得再定义 ' + fn + '——该能力已迁进剪辑器，别在面板重复挂一份');
  }
  assert.ok(!/copyAutosubTranscript/.test(panelSrc), '「一键自动字幕」退役后，其 no_timing 文案复制助手 copyAutosubTranscript 不应残留');
  assert.ok(!/v-if="mp4Url"/.test(panelSrc), '转成 MP4 退役后，结果页不得再挂 mp4Url 成片块');
  assert.ok(!/v-if="editedUrl"/.test(panelSrc), '自动剪掉停顿退役后，结果页不得再挂 editedUrl 成片块');
});

test('录屏创作·停止录制自动进入剪辑器：录完这段（双轨则两台都收尾）后 maybeFinalizeRecording 直接 enterEditor() 进剪辑器编辑（用户 2026-07-15：录完自动进编辑器、不用再手点一下「进入剪辑器」），改前必红', () => {
  // 为什么：录完屏最顺的下一步就是编辑它。原先要用户在结果页再手点一下「进入剪辑器」；用户要「停止录制自动进入编辑器页面，编辑刚刚录制的视频」。
  //   落点＝onRecStop 建好 recBlob/recUrl 后把收官交给 maybeFinalizeRecording（双轨时要等桌面+摄像头两台都收尾、recPending 归零才真进剪辑器，早进会掐了还在录的另一台）；
  //   maybeFinalizeRecording 在有真实字节时直接 enterEditor()——空录像（size 0＝退化情形）不塞进剪辑器、留在结果页别假装能编辑。用户侧「录完自动进编辑器」的承诺分毫不变，只是收官时机改成两台都好了才触发。
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const stop = panelSrc.match(/function onRecStop\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(stop, '面板必须有 onRecStop 收尾函数');
  assert.ok(/maybeFinalizeRecording\(\)/.test(stop[0]), 'onRecStop 收尾后必须把收官交给 maybeFinalizeRecording()（双轨要等两台都收尾才进剪辑器，别在这里直接进）');
  const fin = panelSrc.match(/function maybeFinalizeRecording\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fin, '面板必须有 maybeFinalizeRecording 收官函数（两台都收尾才真进剪辑器）');
  assert.ok(/enterEditor\(\)/.test(fin[0]), 'maybeFinalizeRecording 里必须调用 enterEditor()，录完自动进剪辑器（别让用户再手点一下「进入剪辑器」）');
  assert.ok(/\.size\s*>\s*0/.test(fin[0]), '自动进剪辑器前必须先判 blob.size > 0——空录像（退化情形）不塞进剪辑器，留在结果页别假装能编辑');
});

// —— 录屏创作·一键「转成 GIF」把短录屏转成到处能自动循环播放的动图（用户 2026-07-14「继续优化录屏创作」）——
test('录屏创作·一键「转成 GIF」：把短录屏降帧+缩宽转成到处能自动循环播放的动图（贴进聊天 / 文档 / 工单即播、不用播放器），复用转 MP4 那条流式管道', async () => {
  // 为什么：短录屏最常见的去处是「贴进聊天/文档/工单里让人一眼看到操作」，MP4 要点开播、GIF 贴上就自动循环播；
  //   一键在本机 ffmpeg 降帧+缩宽+自适应调色板转出体积可控的 GIF。全链源码门禁——引擎子命令、后端路由、前端 API，任一处被静默改坏当场红灯。
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-gif'/.test(engineRunSrc), 'runEngineStudio 子命令联合类型必须含 studio-gif（否则 spawn 引擎会被 TS 拦下）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/\/gif/.test(routesSrc), '后端必须挂 POST /gif 路由');
  assert.ok(/'studio-gif'/.test(routesSrc), '/gif 必须调引擎 studio-gif 真跑 ffmpeg');
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/gif 必须以 NDJSON 边转边推进度');
  assert.ok(
    /bytes === 0/.test(routesSrc) && routesSrc.includes('没有收到录像数据（请先录制或选择一段视频再转成 GIF）'),
    '/gif 空录像体仍必须在 spawn/流式之前先如实 400、且报 gif 专属人话（2026-08-25 前言归一·守住 e2e-studio ⑪ 诚实边界）',
  );
  assert.ok(/name: 'converted\.gif'[\s\S]{0,80}image\/gif/.test(routesSrc), '/gif 成片必须以 image/gif 落媒体库（同源可直接 <img src> 播）');

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function studioGif/.test(studioApiSrc), '前端必须导出 studioGif');
  assert.ok(/\/api\/studio\/gif/.test(studioApiSrc), 'studioGif 必须打 /api/studio/gif');
  assert.ok(/octet-stream/.test(studioApiSrc), 'studioGif 必须以 octet-stream 直传原始字节（绕开 JSON 体积上限）');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioGif 必须用 readNdjsonStream 逐行读进度流');
});

// —— 录屏创作·一键「裁掉片头片尾」按秒数掐掉开头 / 结尾（用户 2026-07-14「继续优化录屏创作」）——
test('录屏创作·一键「裁掉片头片尾」：按秒数掐掉开头手忙脚乱、去掉结尾伸手去停的几秒（帧级精确切、重编码成通用 MP4），和「自动剪掉停顿」互补——那个剪中间、这个裁两头；掐头去尾都填 0 或加起来比整段还长如实告知绝不产空片', async () => {
  // 为什么：裁掉片头片尾是录屏最常用的一刀（开头手忙脚乱、结尾伸手去停），和「自动剪掉停顿」不是一回事（那个自动找中间静止/静音段、这个按秒数精确裁两头）。
  //   全在本机 ffmpeg `-ss/-to` 帧级精确切、无大模型不联网。全链源码门禁——引擎子命令、后端路由、前端 API，任一处被静默改坏当场红灯。
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-trim'/.test(engineRunSrc), 'runEngineStudio 子命令联合类型必须含 studio-trim（否则 spawn 引擎会被 TS 拦下）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/'\/trim'/.test(routesSrc), '后端必须挂 POST /trim 路由');
  assert.ok(/'studio-trim'/.test(routesSrc), '/trim 必须调引擎 studio-trim 真跑 ffmpeg');
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/trim 必须以 NDJSON 边裁边推进度（含「没什么可裁」「裁完没画面」也走流内事件）');
  assert.ok(
    /bytes === 0/.test(routesSrc) && routesSrc.includes('没有收到录像数据（请先录制或选择一段视频再裁剪片头片尾）'),
    '/trim 空录像体仍必须在 spawn/流式之前先如实 400、且报 trim 专属人话（2026-08-25 前言归一·守住 e2e-studio ⑬ 诚实边界）',
  );
  assert.ok(/headSec[\s\S]{0,120}tailSec/.test(routesSrc), '/trim 必须把掐头 headSec / 去尾 tailSec 透给引擎（否则裁不到用户说的位置）');
  assert.ok(/name: 'converted-trim\.mp4'[\s\S]{0,80}video\/mp4/.test(routesSrc), '/trim 成片必须以 video/mp4 落媒体库（同源可直接 <video src> 播）');

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function studioTrim/.test(studioApiSrc), '前端必须导出 studioTrim');
  assert.ok(/\/api\/studio\/trim/.test(studioApiSrc), 'studioTrim 必须打 /api/studio/trim');
  assert.ok(/octet-stream/.test(studioApiSrc), 'studioTrim 必须以 octet-stream 直传原始字节（绕开 JSON 体积上限）');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioTrim 必须用 readNdjsonStream 逐行读进度流');
  assert.ok(/q\.set\('head'[\s\S]{0,120}q\.set\('tail'/.test(studioApiSrc), 'studioTrim 必须把 headSec / tailSec 拼进 query（后端从 query 读掐头去尾）');
});

// —— 录屏创作·一键「截取封面图」把某一刻定格成静帧 PNG（用户 2026-07-14「继续优化录屏创作」）——
test('录屏创作·一键「截取封面图」：把预览此刻定格的画面截成一张原生分辨率静帧 PNG（当视频封面/缩略图/文档配图），不用填秒数——想截哪一帧就把预览拖到那儿、点一下就截；时刻非法（负数、远超片长）如实告知绝不产空图，停在片尾也照样截到最后一帧', async () => {
  // 为什么：截封面图是录屏产出的第四类成品（成片 MP4 / 动图 GIF / 声音 MP3 / 静图 PNG），做缩略图/文档配图高频用；和「AI 封面/海报」两回事（那是生成的设计稿、这是视频里真实的一帧）。
  //   全在本机 ffmpeg（-ss 定位 + 单帧 PNG）、无大模型不联网。全链源码门禁——引擎子命令、后端路由、前端 API，任一处被静默改坏当场红灯。
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-frame'/.test(engineRunSrc), 'runEngineStudio 子命令联合类型必须含 studio-frame（否则 spawn 引擎会被 TS 拦下）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/'\/frame'/.test(routesSrc), '后端必须挂 POST /frame 路由');
  assert.ok(/'studio-frame'/.test(routesSrc), '/frame 必须调引擎 studio-frame 真跑 ffmpeg 截帧');
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/frame 必须以 NDJSON 边截边推进度（含「时刻非法」也走流内事件）');
  assert.ok(
    /bytes === 0/.test(routesSrc) && routesSrc.includes('没有收到录像数据（请先录制或选择一段视频再截取封面图）'),
    '/frame 空录像体仍必须在 spawn/流式之前先如实 400、且报 frame 专属人话（2026-08-25 前言归一·守住 e2e-studio ⑮ 诚实边界）',
  );
  assert.ok(/const atSec = Number\(q\.atSec\)/.test(routesSrc), '/frame 必须从 query 读截取时刻 atSec（否则不知道截第几秒）');
  assert.ok(/srcPath, outPath, atSec/.test(routesSrc), '/frame 必须把 atSec 随 srcPath/outPath 一起下发引擎 studio-frame（否则截取时刻传丢了）');
  assert.ok(/name: 'cover\.png'[\s\S]{0,80}image\/png/.test(routesSrc), '/frame 封面必须以 image/png 落媒体库（归到 images/ 分类、同源可直接 <img src> 显示）');

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function studioGrabFrame/.test(studioApiSrc), '前端必须导出 studioGrabFrame');
  assert.ok(/\/api\/studio\/frame/.test(studioApiSrc), 'studioGrabFrame 必须打 /api/studio/frame');
  assert.ok(/octet-stream/.test(studioApiSrc), 'studioGrabFrame 必须以 octet-stream 直传原始字节（绕开 JSON 体积上限）');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioGrabFrame 必须用 readNdjsonStream 逐行读进度流');
  assert.ok(/q\.set\('atSec'/.test(studioApiSrc), 'studioGrabFrame 必须把截取时刻 atSec 拼进 query（后端从 query 读截第几秒）');
});

// —— 录屏创作·一键「视频概览图」把整段录像等距抽 9 帧拼成 3×3 缩略图墙（用户 2026-07-14「继续优化录屏创作」）——
test('录屏创作·一键「视频概览图」：把整段屏幕录像等距抽 9 帧拼成一张 3×3 缩略图墙 PNG（一眼看全整段讲了啥、贴进文档/工单/汇报当目录页），不用填任何参数、点一下就出；和「截取封面图」两回事（那个只挑一帧当主视觉、这个是整段全貌的九宫格）', async () => {
  // 为什么：一段几十分钟的录屏，别人没耐心从头看——「视频概览图」把整段等距抽 9 帧拼成一张缩略图墙，一屏就看全讲了哪几段，当目录页最省事。
  //   全在本机 ffmpeg（fps 等距抽帧 + tile 拼图），无大模型不联网。全链源码门禁——引擎子命令、后端路由、前端 API，任一处被静默改坏当场红灯。
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-storyboard'/.test(engineRunSrc), 'runEngineStudio 子命令联合类型必须含 studio-storyboard（否则 spawn 引擎会被 TS 拦下）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/'\/storyboard'/.test(routesSrc), '后端必须挂 POST /storyboard 路由');
  assert.ok(/'studio-storyboard'/.test(routesSrc), '/storyboard 必须调引擎 studio-storyboard 真跑 ffmpeg 抽帧拼图');
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/storyboard 必须以 NDJSON 边抽帧边推进度');
  assert.ok(
    /bytes === 0/.test(routesSrc) && routesSrc.includes('没有收到录像数据（请先录制或选择一段视频再生成概览图）'),
    '/storyboard 空录像体仍必须在 spawn/流式之前先如实 400、且报 storyboard 专属人话（2026-08-25 前言归一·守住 e2e-studio ⑰ 诚实边界）',
  );
  assert.ok(/name: 'board\.png'[\s\S]{0,80}image\/png/.test(routesSrc), '/storyboard 概览图必须以 image/png 落媒体库（归到 images/ 分类、同源可直接 <img src> 显示）');

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function studioStoryboard/.test(studioApiSrc), '前端必须导出 studioStoryboard');
  assert.ok(/\/api\/studio\/storyboard/.test(studioApiSrc), 'studioStoryboard 必须打 /api/studio/storyboard');
  assert.ok(/octet-stream/.test(studioApiSrc), 'studioStoryboard 必须以 octet-stream 直传原始字节（绕开 JSON 体积上限）');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioStoryboard 必须用 readNdjsonStream 逐行读进度流');
});

// —— 录屏创作·一键「转竖屏」横屏录像→9:16 手机竖屏、两侧模糊铺底不留黑边不变形（用户 2026-07-14「继续优化录屏创作」）——
test('录屏创作·一键「转竖屏」：把横屏录像一键转成 9:16 手机竖屏（发抖音/视频号/小红书竖屏短视频专用）——画面居中按宽铺满、不裁掉任何内容、绝不拉伸变形，上下留白拿同一画面放大模糊铺底、干净不留黑边；转竖屏是纯几何操作，故按钮不做 recHadAudio 门控；源画面本就是竖屏（高>宽）则引擎如实 already_vertical 拦下、绝不产一份和原片几乎一样的假片', async () => {
  // 为什么：横屏录的电脑演示直接发抖音/视频号，两侧会被平台补上大黑边、画面小得看不清——「转竖屏」把画面居中按宽铺满 9:16 画布、上下空白拿同一画面放大 gblur 模糊铺底，既不裁内容也不拉伸变形，成片就是竖屏满屏的短视频。
  //   全在本机 ffmpeg（scale+crop+gblur+overlay 滤镜链，不需模型文件），无大模型不联网、零参数（目标 9:16 固定，符合面板「能推断别手填」）。诚实红线：源本就是竖屏（sh>sw）就没什么可转，引擎如实回 already_vertical、绝不重编码一份和原片几乎一样的假片。
  //   全链源码门禁——引擎子命令、后端路由、前端 API，任一处被静默改坏当场红灯。
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-vertical'/.test(engineRunSrc), 'runEngineStudio 子命令联合类型必须含 studio-vertical（否则 spawn 引擎会被 TS 拦下）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/'\/vertical'/.test(routesSrc), '后端必须挂 POST /vertical 路由');
  assert.ok(/'studio-vertical'/.test(routesSrc), '/vertical 必须调引擎 studio-vertical 真跑 ffmpeg 模糊背景 + 居中前景 overlay 重编码');
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/vertical 必须以 NDJSON 边转边推进度');
  assert.ok(
    /bytes === 0/.test(routesSrc) && routesSrc.includes('没有收到录像数据（请先录制或选择一段视频再转竖屏）'),
    '/vertical 空录像体仍必须在 spawn/流式之前先如实 400、且报转竖屏专属人话（2026-08-25 前言归一 upload.ts·判在 receiveUpload、专属人话在端点调用点·守住 e2e-studio ㉓ 诚实边界）',
  );
  assert.ok(/name: 'vertical\.mp4'[\s\S]{0,80}video\/mp4/.test(routesSrc), '/vertical 成品必须以 video/mp4 落媒体库（归到 video/ 分类、同源可直接 <video src> 播放）');

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function studioVertical/.test(studioApiSrc), '前端必须导出 studioVertical');
  assert.ok(/\/api\/studio\/vertical/.test(studioApiSrc), 'studioVertical 必须打 /api/studio/vertical');
  assert.ok(/octet-stream/.test(studioApiSrc), 'studioVertical 必须以 octet-stream 直传原始字节（绕开 JSON 体积上限）');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioVertical 必须用 readNdjsonStream 逐行读进度流');
});

// —— 视频创作台·工程存档（设计文档 §7.1 数据模型 / §7.2 原子落盘·无独立数据库 / §7.4 自动保存与恢复；开发计划一期 1.6/1.7）——
//    工程＝一次创作的完整可编辑数据（画布/轨道/字幕/参数），一工程一文件、按属主分目录、绝不引入独立数据库。
//    下面几条把「§7.2 断电写一半也不损坏原文件、损坏可回退上次成功副本」「§7.4 保存只动提交的字段、已删不复活」
//    「属主隔离」「体积上限防撑爆磁盘」「路径穿越 id 一律拒」这些血泪铁律钉成断言——谁日后改坏，跑一次 npm test 立刻红。

// —— 基本闭环：新建缺省横版空轨道；保存只动提交的字段（没传的绝不清空）；删了就打不开、且绝不"复活" ——
test('视频创作台·工程存档：新建缺省横版空轨道、保存只动提交的字段（没传的绝不清空）、删了绝不复活', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studioproj-'));
  try {
    const store = new StudioProjectStore(root);
    const p = store.create('u1', { name: '片子' });
    assert.equal(p.name, '片子');
    assert.deepEqual(p.canvas, { kind: 'landscape', fit: 'contain' }, '缺省画布＝横版 landscape/contain');
    assert.deepEqual(p.tracks, [], '缺省空轨道');
    assert.deepEqual(p.subtitles, [], '缺省空字幕');
    assert.ok(p.createdAt > 0 && p.updatedAt === p.createdAt, '新建 createdAt/updatedAt 同一刻');

    const got = store.get('u1', p.id);
    assert.ok(got && got.id === p.id && got.name === '片子', '打开对得上');

    // 保存完整状态
    const saved = store.save('u1', p.id, {
      name: '改名了',
      canvas: { kind: 'portrait', fit: 'cover' },
      tracks: [{ id: 't1' }],
      subtitles: [{ id: 's1' }],
      params: { fps: 30 },
    });
    assert.equal(saved.name, '改名了');
    assert.equal((saved.canvas as Record<string, unknown>).kind, 'portrait', '竖版画布真落盘');
    assert.equal(saved.tracks.length, 1);
    assert.equal(saved.subtitles.length, 1);
    assert.equal(saved.createdAt, p.createdAt, 'createdAt 永远保留最初那次（不被保存重置）');

    // ★只传 name 保存：轨道/字幕/画布绝不被悄悄清空（§7.4 未提供的字段以既有值兜底）
    const partial = store.save('u1', p.id, { name: '又改名' });
    assert.equal(partial.name, '又改名');
    assert.equal(partial.tracks.length, 1, '没提交 tracks → 保留既有，绝不清空');
    assert.equal(partial.subtitles.length, 1, '没提交 subtitles → 保留既有');
    assert.equal((partial.canvas as Record<string, unknown>).kind, 'portrait', '没提交 canvas → 保留既有');

    // 删除 → 打不开 → 保存到已删 id 报 not_found（不复活）→ 幂等再删 false
    assert.equal(store.remove('u1', p.id), true, '删除成功');
    assert.equal(store.get('u1', p.id), null, '删了就打不开');
    assert.throws(
      () => store.save('u1', p.id, { name: 'x' }),
      (e: unknown) => e instanceof StudioProjectError && e.code === 'not_found',
      '保存到已删 id → not_found，绝不复活',
    );
    assert.equal(store.remove('u1', p.id), false, '再删一次幂等 false、不报错');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— §7.2 原子落盘·副本回退：保存前先留 .bak；主文件损坏时打开自动回退到上次成功保存的副本（断电写一半不丢工程）——
test('视频创作台·工程存档：保存前先留 .bak 副本；主文件损坏时打开自动回退到上次成功保存的副本，且允许拿完整状态覆盖恢复', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studioproj-bak-'));
  try {
    const store = new StudioProjectStore(root);
    const p = store.create('u1', { name: '初稿' });
    store.save('u1', p.id, { name: '第一次保存', tracks: [{ id: 't1' }] });
    store.save('u1', p.id, { name: '第二次保存', tracks: [{ id: 't1' }, { id: 't2' }] });

    const file = path.join(root, 'studio-projects', 'u1', p.id + '.json');
    assert.ok(fs.existsSync(file + '.bak'), '每次保存前把当前主文件另存 .bak 副本');

    // 主文件损坏（模拟断电写一半 / 磁盘坏块）
    fs.writeFileSync(file, '{ 这不是合法 json', 'utf-8');
    const recovered = store.get('u1', p.id);
    assert.ok(recovered, '主文件损坏也能打开（回退副本），绝不当空');
    assert.equal(recovered!.name, '第一次保存', '回退到上次成功保存的副本（§7.4 未保存丢失≤一个自动保存周期）');
    assert.equal(recovered!.tracks.length, 1, '副本里的轨道也如实回来');

    // 主文件损坏时允许前端拿完整状态覆盖恢复（且不拿损坏内容盖掉好副本）
    const restored = store.save('u1', p.id, {
      name: '覆盖恢复',
      canvas: { kind: 'square', fit: 'contain' },
      tracks: [],
      subtitles: [],
      params: {},
    });
    assert.equal(restored.name, '覆盖恢复', '主文件损坏时前端可拿完整状态覆盖恢复');
    assert.equal(store.get('u1', p.id)!.name, '覆盖恢复', '恢复后主文件已好、可正常打开');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 属主隔离：按属主分目录，一个用户的工程另一个用户看不到、打不开、删不掉（与生成图/我的录像同一 safeSeg 口径）——
test('视频创作台·工程存档：按属主分目录隔离——一个用户的工程另一个用户看不到、打不开、删不掉', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studioproj-iso-'));
  try {
    const store = new StudioProjectStore(root);
    const a = store.create('userA', { name: 'A的片子' });
    store.create('userB', { name: 'B的片子' });
    assert.equal(store.list('userA').length, 1, 'A 只看到自己的');
    assert.equal(store.list('userA')[0].name, 'A的片子');
    assert.equal(store.get('userB', a.id), null, 'B 用 A 的工程 id 也打不开（不在 B 的目录）');
    assert.equal(store.remove('userB', a.id), false, 'B 删不掉 A 的工程');
    assert.ok(store.get('userA', a.id), 'A 的工程仍在（没被 B 误删）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 体积上限 + 列表韧性：单个工程超 8MB 拒存（防撑爆磁盘）；列表里有坏文件也照列（占位名·绝不让一个坏文件把整张表打没）——
test('视频创作台·工程存档：超体积上限拒存（拒存前原工程不动）；列表里有坏文件照列占位名、不打没整张表', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studioproj-cap-'));
  try {
    const store = new StudioProjectStore(root);
    const p = store.create('u1', { name: '正常工程' });
    const huge = 'x'.repeat(9 * 1024 * 1024); // 9MB > 8MB 上限
    assert.throws(
      () => store.save('u1', p.id, { tracks: [{ id: 't', blob: huge }] }),
      (e: unknown) => e instanceof StudioProjectError && e.code === 'too_large',
      '工程数据超 8MB 上限 → too_large 拒存',
    );
    assert.ok(store.get('u1', p.id), '拒存发生在写盘前——原工程仍在、可打开');

    const bad = store.create('u1', { name: '会被弄坏的' });
    const badFile = path.join(root, 'studio-projects', 'u1', bad.id + '.json');
    fs.writeFileSync(badFile, '{ 坏了', 'utf-8'); // 新建即坏、无 .bak 可退
    const list = store.list('u1');
    assert.equal(list.length, 2, '坏文件不把整张列表打没');
    const badItem = list.find((x) => x.id === bad.id);
    assert.ok(badItem && /无法读取/.test(badItem.name), '读不了的工程用占位名如实标注');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 工程存档编解码（集中式工程状态仓·前端纯核）：编码只装影响成片的状态、往返无损、解码宽容不崩（设计文档 §7.1/§7.2/§7.4）——
test('视频创作台·工程存档编解码：编码只装影响成片的状态、解码往返无损（画布/轨道/字幕样式/素材分辨率一个不丢·subtitles 不另存一份）', async () => {
  const D = await import('../../frontend/src/utils/studio-project-doc.js');
  const T = await import('../../frontend/src/utils/timeline.js');

  // 造一份有真实内容的剪辑器状态：视频轨(裁过头) + 字幕轨(两句)，字幕黄字顶部，素材 1920×1080，画布切竖版 cover
  let p = T.createProject(1080, 1920, '#101010');
  const vt = T.addTrack(p, 'video');
  p = T.addClip(vt.project, vt.trackId, { id: 'v0', materialId: 'rec-1', start: 0, duration: 8, inPoint: 2 });
  p = T.addSubtitleTrack(p, [{ start: 1, end: 3, text: '开场白' }, { start: 4, end: 6, text: '第二句' }]).project;
  p = T.setCanvas(p, 1080, 1920, 'cover');
  const state = {
    project: p, subColor: 'yellow' as const, subPos: 'top' as const, srcW: 1920, srcH: 1080,
    srcUrl: '/api/studio/recordings/rec-1/file', srcDurSec: 8, hasAudio: true, materials: [],
  };

  const content = D.toProjectContent(state);
  // subtitles 恒不填：字幕即 text 轨片段·单一可信来源在 tracks（不重复存两份对不上）
  assert.ok(!('subtitles' in content) || content.subtitles === undefined, '信封绝不另存 subtitles（字幕＝text 轨片段·单一可信来源在 tracks）');
  assert.deepStrictEqual(content.canvas, p.canvas, '画布随信封原样带走（含 cover fit）');
  assert.deepStrictEqual(content.tracks, p.tracks, '轨道随信封原样带走（视频轨＋字幕轨·两句字幕）');
  assert.deepStrictEqual(
    content.params,
    { subColor: 'yellow', subPos: 'top', srcW: 1920, srcH: 1080, srcUrl: '/api/studio/recordings/rec-1/file', srcDurSec: 8, hasAudio: true },
    '字幕样式＋素材分辨率＋素材来源引用（同源URL/时长/有无音）进 params',
  );

  // 往返无损：解回来与原状态逐字段相等（影响成片的状态一个不丢·一次性界面态本就不该存）
  assert.deepStrictEqual(D.fromProjectContent(content), state, '编码→解码往返无损');
});

test('视频创作台·工程存档编解码·画中画整段编排随工程存下重开不丢：位置框/旋转/不透明度/来源字幕/源图裁剪解码不丢、零回归、脏值不崩（用户 2026-07-18 所见即所得必须存得住）', async () => {
  const D = await import('../../frontend/src/utils/studio-project-doc.js');
  const T = await import('../../frontend/src/utils/timeline.js');

  // 造一份：底轨主视频（W6 拖过·有显式画面框）＋ 一条画中画叠加轨（拖到某处、转 30°、半透明 0.5、还带一键配图的来源字幕）
  let p = T.createProject(1280, 720, '#000000');
  const vt = T.addTrack(p, 'video');
  p = T.addClip(vt.project, vt.trackId, { id: 'base', materialId: 'rec-1', start: 0, duration: 10, inPoint: 0, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } });
  const ot = T.addTrack(p, 'video'); // 第 2 条视频轨＝画中画叠加轨
  p = T.addClip(ot.project, ot.trackId, {
    id: 'pip', materialId: 'rec-2', start: 1, duration: 4, inPoint: 0,
    box: { x: 0.6, y: 0.05, w: 0.35, h: 0.35 }, rotate: 30, opacity: 0.5, sourceText: '这句配的图',
    crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.5 }, // 源图裁剪（图片在线实时剪切·只取素材中间一块）——同样必须存得住
    shape: 'circle', // 画中画外形（圆角/圆形·用户 2026-07-20）——也必须随工程存下、重开不丢
    border: 'glass', // 画中画边框（玻璃质感·用户 2026-07-20）——同样必须随工程存下
  });
  const state = {
    project: p, subColor: 'white' as const, subPos: 'bottom' as const, srcW: 1920, srcH: 1080,
    srcUrl: '/api/studio/recordings/rec-1/file', srcDurSec: 10, hasAudio: true, materials: [],
  };

  // 编码把整段编排原样带走（tracks 原样·含 box/rotate/opacity/sourceText——后端只做不透明信封存）
  const content = D.toProjectContent(state);
  assert.deepStrictEqual(content.tracks, p.tracks, '编码把画中画整段编排原样带走（底轨框＋画中画框/旋转/透明度/来源字幕）');

  // 解码往返无损（这条先红——修 sanitizeClips 之前 box/rotate/opacity/sourceText 全被解码丢弃、重开画中画回到缺省位置/正着/全不透明·来源字幕丢了图生视频没了那句）
  const back = D.fromProjectContent(content);
  assert.deepStrictEqual(back, state, '带画中画位置/旋转/不透明度/来源字幕的工程·编码→解码往返无损（重开不回缺省）');
  // 逐字段点名（防以后有人从 sanitizeClips 拿掉某字段又靠别的巧合让整体 deepEqual 蒙混过关）
  const pipBack = requiredClip(back.project, 'pip');
  assert.deepStrictEqual(pipBack.box, { x: 0.6, y: 0.05, w: 0.35, h: 0.35 }, '画中画位置框重开还在');
  assert.strictEqual(pipBack.rotate, 30, '画中画旋转角重开还在');
  assert.strictEqual(pipBack.opacity, 0.5, '画中画不透明度重开还在');
  assert.strictEqual(pipBack.sourceText, '这句配的图', '画中画来源字幕重开还在（图生视频要用那句）');
  assert.deepStrictEqual(pipBack.crop, { x: 0.25, y: 0.1, w: 0.5, h: 0.5 }, '画中画源图裁剪框重开还在（在线实时剪切·所见即所得存得住）');
  assert.strictEqual(pipBack.shape, 'circle', '画中画外形（圆形）重开还在（圆角/圆形随工程存下·用户 2026-07-20）');
  assert.strictEqual(pipBack.border, 'glass', '画中画边框（玻璃质感）重开还在（随工程存下·用户 2026-07-20）');
  assert.deepStrictEqual(requiredClip(back.project, 'base').box, { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, '底轨显式框（W6 拖过）重开还在');

  // 零回归：没设过这些的老片段解回来一个多余字段都不挂（与旧工程 JSON 一字不差）
  let bare = T.createProject(1280, 720, '#000000');
  const bvt = T.addTrack(bare, 'video');
  bare = T.addClip(bvt.project, bvt.trackId, { id: 'v0', materialId: 'rec-1', start: 0, duration: 5, inPoint: 0 });
  const plainBack = D.fromProjectContent(D.toProjectContent({
    project: bare, subColor: 'white' as const, subPos: 'bottom' as const, srcW: 1280, srcH: 720, srcUrl: '', srcDurSec: 0, hasAudio: false, materials: [],
  }));
  const plainClip = requiredClip(plainBack.project, 'v0');
  assert.ok(!('box' in plainClip) && !('rotate' in plainClip) && !('opacity' in plainClip) && !('sourceText' in plainClip) && !('crop' in plainClip) && !('shape' in plainClip) && !('border' in plainClip),
    '没设过画中画变换/裁剪/外形/边框的老片段解回来不挂任何多余字段（零回归·旧工程 JSON 一字不差）');

  // 脏值兜住不崩：显式全透明 opacity:0 如实留、越界旋转夹一整圈、框是数组等坏值当没设、非数旋转/透明度退缺省不挂
  const dirty = D.fromProjectContent({
    tracks: [{ id: 't', kind: 'video', clips: [
      { id: 'a', materialId: 'm', start: 0, duration: 1, inPoint: 0, opacity: 0, rotate: 720, crop: { x: 0, y: 0, w: 1, h: 1 } }, // 全透明如实留·旋转夹到 360·满幅裁剪当没裁不挂
      { id: 'b', materialId: 'm', start: 1, duration: 1, inPoint: 0, box: [1, 2], rotate: 'x', opacity: 'y', crop: [1, 2] },      // 坏值一律当没设·不挂
      { id: 'c', materialId: 'm', start: 2, duration: 1, inPoint: 0, crop: { x: 0.8, y: 0.8, w: 0.5, h: 0.5 } },                  // 越界裁剪框→收口进源图内后如实留
    ] }],
  } as never);
  const da = requiredClip(dirty.project, 'a');
  assert.strictEqual(da.opacity, 0, '显式全透明 opacity:0 如实保留（不当缺省丢·区别于「没设过」）');
  assert.strictEqual(da.rotate, 360, '越界旋转夹到一整圈内 [-360,360]');
  assert.ok(!('crop' in da), '满幅裁剪 {0,0,1,1}＝整幅都要·当没裁·不挂 crop 字段（零回归）');
  const db = requiredClip(dirty.project, 'b');
  assert.ok(!('box' in db) && !('rotate' in db) && !('opacity' in db) && !('crop' in db), '坏值（数组框/裁剪·非数旋转透明度）一律当没设·不挂多余字段·绝不抛');
  const dc = requiredClip(dirty.project, 'c');
  assert.deepStrictEqual(dc.crop, { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, '越界裁剪框解码即收口进源图内（右下夹回 1−size·重开不越界不炸）');
});

test('视频创作台·分割画中画片段：切出的两半「位置框/效果链/样式」各自独立·不共享引用（改一半的画中画位置绝不悄悄挪动另一半）——与复制同一道防线（用户 2026-07-18·改一处先摸全链）', async () => {
  // 「一段拷成多段·多段同时存活」的两个操作——复制 duplicateClip 与分割 splitClipAt——都必须深拷 box/effects/style，
  //   否则拷出来的几份共享同一 box/效果链引用（改一份的画中画位置/效果连另一份也跟着变·所见不所得）。复制早有这道防线，
  //   分割此前漏了（两半都是 {...c} 浅拷·共享同一 box/effects）。这条钉死：分割也走同一道防线（收口于 withDeepCopiedClipParts）。
  const T = await import('../../frontend/src/utils/timeline.js');

  // 造一个带「位置框 + 效果链（含参数）+ 旋转/透明度」的画中画片段（放第 2 条视频轨＝叠加层），时长够长好在中间切一刀
  let p = T.createProject(1280, 720, '#000000');
  const vt = T.addTrack(p, 'video');
  p = T.addClip(vt.project, vt.trackId, { id: 'base', materialId: 'rec-1', start: 0, duration: 10, inPoint: 0 });
  const ot = T.addTrack(p, 'video'); // 第 2 条视频轨＝画中画叠加轨
  p = T.addClip(ot.project, ot.trackId, {
    id: 'pip', materialId: 'rec-2', start: 0, duration: 8, inPoint: 0,
    box: { x: 0.6, y: 0.05, w: 0.35, h: 0.35 }, rotate: 30, opacity: 0.5,
    effects: [{ type: 'speed', params: { rate: 2 } }],
  });

  // 在第 4 秒把画中画一刀两断
  const split = T.splitClipAt(p, 'pip', 4);
  const first = requiredClip(split, 'pip');    // 前半（原 id）
  const second = requiredClip(split, 'pip-b'); // 后半（新 id -b）
  assert.ok(first && second, '分割后前后两半都在（原 id ＋ -b）');

  // ① 原始值字段（旋转/透明度·primitive 复制天然独立）与位置框值两半都照带（切开只分时间·不动画面摆位/变换）
  assert.strictEqual(first.rotate, 30, '前半保留旋转 30°');
  assert.strictEqual(second.rotate, 30, '后半保留旋转 30°');
  assert.strictEqual(first.opacity, 0.5, '前半保留半透明 0.5');
  assert.strictEqual(second.opacity, 0.5, '后半保留半透明 0.5');
  assert.deepStrictEqual(first.box, { x: 0.6, y: 0.05, w: 0.35, h: 0.35 }, '前半位置框照带');
  assert.deepStrictEqual(second.box, { x: 0.6, y: 0.05, w: 0.35, h: 0.35 }, '后半位置框照带');

  // ② 关键（这条先红——旧 splitClipAt 两半 {...c} 浅拷·共享同一 box/effects 引用）：两半的可变子对象必须各自独立
  assert.ok(first.box !== second.box, '两半的位置框必须是各自独立的对象（不共享引用）');
  const fe = first.effects;
  const se = second.effects;
  assert.ok(fe && se && fe[0] && se[0], '分割后两段都应保留效果链');
  assert.ok(fe !== se, '两半的效果链必须是各自独立的数组（不共享引用）');
  assert.ok(fe[0] !== se[0], '两半效果链里的每层效果也各自独立（连元素一并深拷·不共享引用）');
  assert.ok(fe[0].params !== se[0].params, '两半效果参数对象也各自独立（params 深拷）');
  assert.deepStrictEqual(fe[0], { type: 'speed', params: { rate: 2 } }, '深拷不丢内容：前半效果值原样');
  assert.deepStrictEqual(se[0], { type: 'speed', params: { rate: 2 } }, '深拷不丢内容：后半效果值原样');

  // ③ 行为佐证：把后半的画中画位置挪到左上，前半位置框纹丝不动（各改各的·改一半绝不牵连另一半）
  const moved = T.setClipBox(split, 'pip-b', { x: 0.05 });
  assert.strictEqual(requiredClip(moved, 'pip').box?.x, 0.6, '把后半挪到左上后·前半位置框原地不动（0.6·不被牵连）');
  const movedBox = requiredClip(moved, 'pip-b').box;
  assert.ok(movedBox && movedBox.x < 0.1, '后半确实挪到了左上（其自身位置照改·各改各的）');
});

test('视频创作台·工程存档编解码·整片输出效果随工程存下重开不丢：outputEffects 编进 params、解回 project·去重定序、脏值不崩、没挂就不写字段（零回归）', async () => {
  const D = await import('../../frontend/src/utils/studio-project-doc.js');
  const T = await import('../../frontend/src/utils/timeline.js');

  // 造一份挂了两个整片输出效果（乱序给·美化衬底＋加进度条）的剪辑器状态
  let p = T.createProject(1280, 720, '#000000');
  const vt = T.addTrack(p, 'video');
  p = T.addClip(vt.project, vt.trackId, { id: 'v0', materialId: 'rec-1', start: 0, duration: 6, inPoint: 0 });
  p = T.toggleOutputEffect(p, 'progress'); // 乱序：先加进度条
  p = T.toggleOutputEffect(p, 'beautify'); // 再美化衬底——编码时必须归一成固定顺序先衬底后进度条
  const state = {
    project: p, subColor: 'white' as const, subPos: 'bottom' as const, srcW: 1280, srcH: 720,
    srcUrl: '/api/studio/recordings/rec-1/file', srcDurSec: 6, hasAudio: false, materials: [],
  };

  // 编码：整片输出效果落进 params.outputEffects（不新加顶层信封字段·后端不透明存·前后端信封不漂移），且按固定顺序先衬底后进度条
  const content = D.toProjectContent(state);
  assert.ok(!('outputEffects' in content), '整片输出效果绝不放顶层信封字段（放 params 里·后端 doc 结构一字不动）');
  assert.deepStrictEqual(content.params?.outputEffects, ['beautify', 'progress'], 'outputEffects 编进 params·去重定序后先美化衬底后加进度条');

  // 解码：整片输出效果重建回 project.outputEffects（重开工程不丢），往返无损
  const back = D.fromProjectContent(content);
  assert.deepStrictEqual(back.project.outputEffects, ['beautify', 'progress'], '解码把整片输出效果重建回 project·重开不丢');
  assert.deepStrictEqual(back, state, '带整片输出效果的工程·编码→解码往返无损');

  // 没挂整片效果＝不写 params.outputEffects 字段（与旧工程 JSON 一字不差·零回归）
  let bare = T.createProject(1280, 720, '#000000');
  const plain = D.toProjectContent({
    project: bare, subColor: 'white' as const, subPos: 'bottom' as const, srcW: 1280, srcH: 720, srcUrl: '', srcDurSec: 0, hasAudio: false, materials: [],
  });
  assert.ok(!('outputEffects' in (plain.params ?? {})), '没挂整片效果就不写 params.outputEffects 字段（零回归·旧工程 JSON 不变）');
  assert.ok(D.fromProjectContent(plain).project.outputEffects === undefined, '没挂整片效果解回来 project 也不带 outputEffects 键');

  // 解码宽容：手改/损坏的 params.outputEffects（脏值/未知/重复/非数组）一律安全归一、绝不崩
  const dirty = D.fromProjectContent({ params: { outputEffects: ['progress', 'progress', 'no_such', 3, 'beautify'] } } as never);
  assert.deepStrictEqual(dirty.project.outputEffects, ['beautify', 'progress'], '脏 outputEffects 去重去未知定序（先衬底后进度条）·不崩');
  assert.ok(D.fromProjectContent({ params: { outputEffects: 'nope' } } as never).project.outputEffects === undefined, 'outputEffects 非数组→当没挂（不崩·不带键）');
});

test('视频创作台·工程存档编解码·智能海报衬底：同源/网络地址随工程存下重开不丢；本机会话临时地址（blob:/data:）存档一律丢掉（与源视频同一条不可持久线·绝不把开不了的地址塞回画布）', async () => {
  const D = await import('../../frontend/src/utils/studio-project-doc.js');
  const T = await import('../../frontend/src/utils/timeline.js');
  const mkState = (poster?: string) => {
    let p: any = T.createProject(1080, 1920, '#000000'); // 竖版·四周有空白才用得上海报
    if (poster) p = T.setCanvasPoster(p, poster);
    return { project: p, subColor: 'white' as const, subPos: 'bottom' as const, srcW: 1080, srcH: 1920, srcUrl: '/api/studio/recordings/rec-1/file', srcDurSec: 6, hasAudio: false, materials: [] };
  };

  // 同源地址：编进 canvas.poster、解回来还在（往返无损）
  const durable = mkState('/api/studio/media/poster-1.jpg');
  const c1 = D.toProjectContent(durable);
  assert.strictEqual(c1.canvas?.poster, '/api/studio/media/poster-1.jpg', '同源海报地址编进 canvas.poster');
  assert.deepStrictEqual(D.fromProjectContent(c1), durable, '带同源海报的工程·编码→解码往返无损');

  // 本机会话临时地址：blob:/data: 一律不存（同源视频不可持久·海报同理），存档时就地丢掉、解回来也不带
  for (const tmp of ['blob:http://x/abc', 'data:image/png;base64,iVBORw0KGgo=']) {
    const c = D.toProjectContent(mkState(tmp));
    assert.ok(!('poster' in (c.canvas ?? {})), `临时海报地址（${tmp.slice(0, 12)}…）存档时丢掉·绝不写进工程`);
    assert.ok(D.fromProjectContent(c).project.canvas.poster === undefined, '解回来 project 也不带临时海报地址');
  }

  // 没设海报＝canvas 不带 poster 键（零回归·旧工程 JSON 不变）
  const bare = D.toProjectContent(mkState());
  assert.ok(!('poster' in (bare.canvas ?? {})), '没设海报就不写 poster 键（零回归）');

  // 解码兜底：手改工程塞进临时地址也拦得住（只收同源/网络地址）
  assert.ok(D.fromProjectContent({ canvas: { width: 1080, height: 1920, background: '#000', poster: 'blob:xxx' } } as never).project.canvas.poster === undefined, '手改塞进 blob: 海报·解码兜住不塞回画布');
  assert.strictEqual(D.fromProjectContent({ canvas: { width: 1080, height: 1920, background: '#000', poster: 'https://cdn/x.jpg' } } as never).project.canvas.poster, 'https://cdn/x.jpg', '网络地址（http(s)）可长期开·解码收进画布');
});

test('视频创作台·工程存档编解码·去黑边开关随工程存下重开不丢：autoDeblack 编进 params、解回 project·没开就不写字段（零回归）', async () => {
  const D = await import('../../frontend/src/utils/studio-project-doc.js');
  const T = await import('../../frontend/src/utils/timeline.js');

  // 造一份开了去黑边的剪辑器状态
  let p = T.createProject(1280, 720, '#000000');
  const vt = T.addTrack(p, 'video');
  p = T.addClip(vt.project, vt.trackId, { id: 'v0', materialId: 'rec-1', start: 0, duration: 6, inPoint: 0 });
  p = T.toggleAutoDeblack(p); // 开去黑边
  const state = {
    project: p, subColor: 'white' as const, subPos: 'bottom' as const, srcW: 1280, srcH: 720,
    srcUrl: '/api/studio/recordings/rec-1/file', srcDurSec: 6, hasAudio: false, materials: [],
  };

  // 编码：去黑边开关落进 params.autoDeblack（不新加顶层信封字段·后端不透明存·前后端信封不漂移）
  const content = D.toProjectContent(state);
  assert.ok(!('autoDeblack' in content), '去黑边开关绝不放顶层信封字段（放 params 里·后端 doc 结构一字不动）');
  assert.strictEqual(content.params?.autoDeblack, true, 'autoDeblack 编进 params');

  // 解码：去黑边开关重建回 project.autoDeblack（重开工程不丢），往返无损
  const back = D.fromProjectContent(content);
  assert.strictEqual(back.project.autoDeblack, true, '解码把去黑边开关重建回 project·重开不丢');
  assert.deepStrictEqual(back, state, '带去黑边开关的工程·编码→解码往返无损');

  // 没开去黑边＝不写 params.autoDeblack 字段（与旧工程 JSON 一字不差·零回归）
  let bare = T.createProject(1280, 720, '#000000');
  const plain = D.toProjectContent({
    project: bare, subColor: 'white' as const, subPos: 'bottom' as const, srcW: 1280, srcH: 720, srcUrl: '', srcDurSec: 0, hasAudio: false, materials: [],
  });
  assert.ok(!('autoDeblack' in (plain.params ?? {})), '没开去黑边就不写 params.autoDeblack 字段（零回归·旧工程 JSON 不变）');
  assert.ok(D.fromProjectContent(plain).project.autoDeblack === undefined, '没开去黑边解回来 project 也不带 autoDeblack 键');

  // 解码宽容：手改/损坏的 params.autoDeblack（非 true 的杂值）一律当没开、绝不崩
  assert.ok(D.fromProjectContent({ params: { autoDeblack: 1 } } as never).project.autoDeblack === undefined, 'autoDeblack 非严格 true（如 1）→当没开（不崩·不带键）');
  assert.ok(D.fromProjectContent({ params: { autoDeblack: 'yes' } } as never).project.autoDeblack === undefined, 'autoDeblack 字符串→当没开（不崩·不带键）');
});

test('视频创作台·工程存档·素材库随工程存下重开能恢复（用户 2026-07-17：画中画/导入/生成素材随工程存下、重开恢复）：素材编进 params.materials·同源地址往返无损·本机临时地址(blob:/data:)存档丢url诚实标缺失·rec-0主素材不重复存·没素材不写字段·解码宽容不崩', async () => {
  const D = await import('../../frontend/src/utils/studio-project-doc.js');
  const T = await import('../../frontend/src/utils/timeline.js');

  // 造一份带「摄像头画中画 + 导入视频 + 配音 + 配图」四条素材的工程（都已换成同源地址·模拟存档前界面已把 blob 字节上传换成同源）
  let p = T.createProject(1080, 1920, '#000000');
  const vt = T.addTrack(p, 'video');
  p = T.addClip(vt.project, vt.trackId, { id: 'v0', materialId: 'rec-0', start: 0, duration: 8, inPoint: 0 });
  const mats: Material[] = [
    { id: 'rec-cam', name: '摄像头', kind: 'video', url: '/api/media/u/video/cam.webm', width: 640, height: 480, durationSec: 8, hasAudio: true },
    { id: 'mat-1', name: '导入片段', kind: 'video', url: '/api/media/u/video/imp.mp4', width: 1920, height: 1080, durationSec: 5 },
    { id: 'mat-tts', name: '配音·开场', kind: 'audio', url: '/api/media/u/audio/tts.mp3', durationSec: 3, hasAudio: true },
    { id: 'mat-img', name: '配图·主题', kind: 'image', url: '/api/media/u/images/pic.png', width: 1080, height: 1920 },
  ];
  const state: StudioEditorState = {
    project: p, subColor: 'white', subPos: 'bottom', srcW: 1080, srcH: 1920,
    srcUrl: '/api/media/u/video/rec0.mp4', srcDurSec: 8, hasAudio: true, materials: mats,
  };

  // 编码：素材落进 params.materials（后端不透明存·不新加顶层信封字段），四条都在、同源地址原样带走
  const content = D.toProjectContent(state);
  assert.ok(!('materials' in content), '素材库快照绝不放顶层信封字段（放 params 里·后端 doc 结构一字不动·前后端信封字段集不漂移）');
  assert.strictEqual(content.params?.materials?.length, 4, '四条素材（摄像头/导入/配音/配图）都编进 params.materials');
  assert.deepStrictEqual(content.params?.materials, mats, '同源地址的素材编码原样带走（画面/声音下次打开都能恢复）');

  // 往返无损：解回来素材一条不丢（重开工程画面/声音恢复）
  const back = D.fromProjectContent(content);
  assert.deepStrictEqual(back.materials, mats, '解码把素材库重建回来·重开不丢');
  assert.deepStrictEqual(back, state, '带素材库的工程·编码→解码往返无损');

  // 本机会话临时地址（blob:/data:）：存档一律丢掉 url（换不到同源地址那条→诚实标缺失·绝不存开不了的地址），素材登记仍在（结构不丢·面板据此诚实标「画面无法恢复·请重新导入」）
  const tmpState: StudioEditorState = { ...state, materials: [
    { id: 'mat-blob', name: '没存下的画中画', kind: 'video', url: 'blob:http://x/abc', width: 1280, height: 720 },
    { id: 'mat-data', name: 'data地址', kind: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
  ] };
  const tm = D.toProjectContent(tmpState).params?.materials ?? [];
  assert.strictEqual(tm.length, 2, '临时地址的素材登记仍存下（结构不丢·面板据此诚实标缺失）');
  assert.ok(tm.every((m) => !('url' in m) || m.url === undefined), '临时地址(blob:/data:)存档一律丢 url·绝不写进开不了的地址');
  assert.strictEqual(tm[0].name, '没存下的画中画', '素材名/类型等登记信息保留（重开仍见这条·只是画面缺失）');

  // rec-0 主素材：绝不进素材清单（它由 srcUrl 单独持久·防重复存两份）——编码滤掉、手改塞进来解码也滤掉
  const withRec0: StudioEditorState = { ...state, materials: [{ id: 'rec-0', name: '本次录像', kind: 'video', url: '/api/media/u/video/rec0.mp4' }, ...mats] };
  assert.strictEqual(D.toProjectContent(withRec0).params?.materials?.length, 4, 'rec-0 主素材不编进 params.materials（由 srcUrl 单独持久·不重复）');
  assert.strictEqual(D.fromProjectContent({ params: { materials: [{ id: 'rec-0', name: 'x', kind: 'video', url: '/api/x' }] } }).materials.length, 0, '手改塞进 rec-0·解码也滤掉（不与派生主素材重复）');

  // 没有额外素材＝不写 params.materials 字段（与旧工程 JSON 一字不差·零回归）
  assert.ok(!('materials' in (D.toProjectContent({ ...state, materials: [] }).params ?? {})), '没额外素材就不写 params.materials 字段（零回归·旧工程 JSON 不变）');

  // 解码宽容：非数组/坏条目（无 id / 未知 kind / 非对象 / 重复 id / 坏数值 / 临时地址）丢坏留好、绝不抛
  assert.deepStrictEqual(D.fromProjectContent({ params: { materials: 'nope' } } as never).materials, [], 'materials 非数组→空（不崩）');
  const dirty = D.fromProjectContent({ params: { materials: [
    { id: 'good', name: '好', kind: 'audio', url: '/api/media/u/audio/a.mp3', durationSec: 2 },
    { id: '', name: '无id', kind: 'video' },
    { id: 'ufo', name: '未知类型', kind: 'sticker' },
    null,
    { id: 'good', name: '重复id', kind: 'video' },
    { id: 'badnum', name: '坏数值', kind: 'video', width: -5, height: 0, durationSec: Number.NaN, url: 'blob:x' },
  ] } } as never).materials;
  assert.strictEqual(dirty.length, 2, '坏条目全丢（无id/未知kind/非对象/重复id）·好的留（good + badnum）');
  assert.strictEqual(dirty[0].id, 'good', '好素材原样留');
  assert.deepStrictEqual(dirty[1], { id: 'badnum', name: '坏数值', kind: 'video' }, '坏数值(负宽/0高/NaN时长)与临时地址一律丢·只留干净登记（诚实标缺失）');
});

test('视频创作台·工程存档·素材字节持久化全链接线：前端 saveProject/autosave 存档前把 blob 素材+海报上传换同源地址→后端 POST /materials（saveStream 按 MIME 归类·绝不落 recordings 污染我的录像）→打开工程把素材装回 addedMaterials（用户 2026-07-17）', () => {
  const editor = readStudioEditorSrc().replace(/\r\n/g, '\n');
  const apiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // ① 前端 API：上传素材字节的函数——octet-stream 直传到 /api/studio/materials、带真实 MIME、返回同源地址
  assert.ok(/export async function studioUploadMaterial\(/.test(apiSrc), 'studio api 必须有 studioUploadMaterial（把本会话 blob 素材字节存进媒体库换同源地址）');
  const upBlock = apiSrc.slice(apiSrc.indexOf('export async function studioUploadMaterial'), apiSrc.indexOf('export async function studioUploadMaterial') + 900);
  assert.ok(/\/api\/studio\/materials/.test(upBlock), 'studioUploadMaterial 打到 /api/studio/materials');
  assert.ok(/application\/octet-stream/.test(upBlock), '素材字节以 octet-stream 直传（不进 JSON/不进内存缓冲）');

  // ② 后端：POST /materials 端点——用 media.saveStream 落盘，按 MIME 自动归类到 images/audio/video，**绝不落 recordings**（免污染「我的录像」库）
  assert.ok(/r\.post\('\/materials'/.test(routesSrc), '后端必须有 POST /materials（工程素材字节持久化端点）');
  const matBlock = routesSrc.slice(routesSrc.indexOf("r.post('/materials'"), routesSrc.indexOf('录屏创作「按时间线导出成片」v1'));
  assert.ok(matBlock.length > 0 && matBlock.length < 3000, 'POST /materials 处理块能定位到（在时间线导出之前）');
  assert.ok(/media\.saveStream\(/.test(matBlock), 'POST /materials 用 media.saveStream 流式落盘（不进内存·同源地址）');
  assert.ok(!/category:\s*'recordings'/.test(matBlock), 'POST /materials 绝不落 recordings 类目（那是「我的录像」库·工程素材落 images/audio/video·免污染）');
  assert.ok(/requirePermission\('studio'\)/.test(matBlock), 'POST /materials 受 studio 权限保护（属主隔离）');

  // ③ 前端组件：存档前先把素材/海报字节换同源地址（persistProjectAssetsForSave），手动保存与自动保存都走它
  assert.ok(/import \{[\s\S]*?studioUploadMaterial[\s\S]*?\} from '\.\.\/api\/studio'/.test(editor), 'StudioEditor 必须引入 studioUploadMaterial');
  assert.ok(/async function persistProjectAssetsForSave\(\)/.test(editor), '必须有 persistProjectAssetsForSave（存档前把本会话素材/海报字节换同源地址）');
  assert.ok(/persistOneAssetUrl\(project\.value\.canvas\.poster/.test(editor), '背景海报（生成素材）也随工程持久化——blob 海报字节上传换同源、重开能恢复');
  assert.ok(/uploadedAssetCache/.test(editor), '会话级上传缓存 uploadedAssetCache——同一条 blob 一次会话只上传一次（防自动保存反复上传）');
  const saveMatches = editor.match(/await persistProjectAssetsForSave\(\)/g) || [];
  assert.ok(saveMatches.length >= 2, '手动保存与自动保存都要先 await persistProjectAssetsForSave（两处都把素材落成同源地址）');

  // ④ 打开工程：把存档里的素材装回 addedMaterials（rec-0 主素材由 srcUrl 重建·滤掉防重复），素材面板/预览据此重解析画面声音
  assert.ok(/addedMaterials\.value = st\.materials\.filter\(\(m\) => m\.id !== 'rec-0'\)/.test(editor), '打开工程时把存档素材装回 addedMaterials（滤掉 rec-0·防与派生主素材重复）');
});

test('视频创作台·工程存档编解码：解码宽容——缺字段给安全缺省、坏轨/坏片段丢坏留好、绝不抛异常把剪辑器带崩（设计文档 §7.4 打开即恢复）', async () => {
  const D = await import('../../frontend/src/utils/studio-project-doc.js');

  // 空/缺省：null / undefined / {} 都给一份能用的默认状态（1280×720 黑底·白字底部·空轨道·素材退画布尺寸）
  for (const empty of [null, undefined, {}]) {
    const s = D.fromProjectContent(empty);
    assert.deepStrictEqual(s.project.canvas, { width: 1280, height: 720, background: '#000000' }, '缺画布→默认 1280×720 黑底');
    assert.deepStrictEqual(s.project.tracks, [], '缺轨道→空数组');
    assert.strictEqual(s.subColor, 'white', '缺字幕颜色→白');
    assert.strictEqual(s.subPos, 'bottom', '缺字幕位置→底部');
    assert.strictEqual(s.srcW, 1280, '缺素材宽→退画布宽');
    assert.strictEqual(s.srcH, 720, '缺素材高→退画布高');
    assert.strictEqual(s.srcUrl, '', '缺素材来源→空串（界面据此当作无源·不瞎指）');
    assert.strictEqual(s.srcDurSec, 0, '缺素材时长→0');
    assert.strictEqual(s.hasAudio, false, '缺有无音→按无声 false（绝不瞎报有声）');
    assert.deepStrictEqual(s.materials, [], '缺素材库→空数组（老工程/新建工程都不崩）');
  }

  // 坏来源引用：srcUrl 非串 / srcDurSec 负数或 NaN / hasAudio 非真值 → 逐个退安全缺省，不崩
  const badSrc = D.fromProjectContent({ params: { srcUrl: 123, srcDurSec: -9, hasAudio: 'yes' } } as never);
  assert.strictEqual(badSrc.srcUrl, '', 'srcUrl 非串→空串');
  assert.strictEqual(badSrc.srcDurSec, 0, 'srcDurSec 负数→夹到 0');
  assert.strictEqual(badSrc.hasAudio, false, 'hasAudio 非严格 true→false（只有正好是 true 才算有声）');
  assert.strictEqual(D.fromProjectContent({ params: { srcDurSec: Number.NaN } } as never).srcDurSec, 0, 'srcDurSec NaN→0');

  // 坏画布字段（宽 0 / 高负 / 背景非串 / fit 乱值）→ 逐个退缺省、不崩、fit 乱值不带过
  const badCanvas = D.fromProjectContent({ canvas: { width: 0, height: -5, background: 123, fit: 'stretch' } } as never);
  assert.deepStrictEqual(badCanvas.project.canvas, { width: 1280, height: 720, background: '#000000' }, '坏画布字段全退缺省（无 fit 键）');

  // 坏轨：非数组→空；混入坏轨（无 id / 未知 kind / 非对象 / clips 非数组）只丢坏的、留好的
  assert.deepStrictEqual(D.fromProjectContent({ tracks: 'nope' } as never).project.tracks, [], 'tracks 非数组→空');
  const mixed = D.fromProjectContent({
    tracks: [
      { id: 't1', kind: 'video', clips: [{ id: 'c1', materialId: 'm', start: 1, duration: 2, inPoint: 0 }] },
      { id: '', kind: 'video', clips: [] },
      { id: 't2', kind: 'ufo', clips: [] },
      null,
      { id: 't3', kind: 'text', clips: 'notarray' },
    ],
  } as never);
  assert.strictEqual(mixed.project.tracks.length, 2, '坏轨全丢、好轨全留（t1 视频轨 + t3 字幕轨）');
  assert.strictEqual(mixed.project.tracks[0].id, 't1');
  assert.strictEqual(mixed.project.tracks[1].id, 't3');
  assert.deepStrictEqual(mixed.project.tracks[1].clips, [], 'clips 非数组→空数组（不崩）');

  // 坏片段：无 id 丢；数值字段 NaN/非数/缺失→0；text 非串不带；好片段原样带过
  const clips = D.fromProjectContent({
    tracks: [{ id: 't', kind: 'text', clips: [
      { id: 'ok', materialId: 'm', start: 3, duration: 4, inPoint: 1, text: '有字幕' },
      { materialId: 'm', start: 0, duration: 1, inPoint: 0 },
      { id: 'nan', start: NaN, duration: 'x', inPoint: undefined, text: 42 },
    ] }],
  } as never).project.tracks[0].clips;
  assert.strictEqual(clips.length, 2, '无 id 片段丢掉（留 ok 与 nan 两条）');
  assert.deepStrictEqual(clips[0], { id: 'ok', materialId: 'm', start: 3, duration: 4, inPoint: 1, text: '有字幕' }, '好片段原样带过');
  assert.deepStrictEqual(clips[1], { id: 'nan', materialId: '', start: 0, duration: 0, inPoint: 0 }, '坏数值全退 0·text 非串不带·materialId 缺→空串');
});

test('视频创作台·工程存档·前后端信封字段一致：前端 StudioProjectContent 与后端 contentOf 取的字段集完全对齐（改一侧漏改另一侧·这条先红）', () => {
  const fe = fs.readFileSync(new URL('../../frontend/src/utils/studio-project-doc.ts', import.meta.url), 'utf8');
  const be = fs.readFileSync(new URL('../src/studio/projects-routes.ts', import.meta.url), 'utf8');

  // 后端 contentOf 从请求体取的字段＝信封的权威字段集
  const beStart = be.indexOf('const contentOf');
  assert.ok(beStart >= 0, '后端 projects-routes.ts 必须有 contentOf（取信封的唯一入口）');
  const beBlock = be.slice(beStart, be.indexOf('};', beStart));
  const beFields = [...new Set(Array.from(beBlock.matchAll(/\bb\.(\w+)/g), (m) => m[1]))].sort();
  assert.deepStrictEqual(beFields, ['canvas', 'name', 'params', 'subtitles', 'tracks'], '后端信封字段＝name/canvas/tracks/subtitles/params（改了先同步前端编解码器与本门禁）');

  // 前端 StudioProjectContent 声明的字段必须与后端一模一样（多一个少一个都算漂移）
  const feStart = fe.indexOf('interface StudioProjectContent');
  assert.ok(feStart >= 0, '前端编解码器必须声明 StudioProjectContent（提交给后端的信封形状）');
  const feBlock = fe.slice(feStart, fe.indexOf('}', feStart));
  const feFields = [...new Set(Array.from(feBlock.matchAll(/^\s*(\w+)\??:/gm), (m) => m[1]))].sort();
  assert.deepStrictEqual(feFields, beFields, '前端信封字段必须与后端 contentOf 完全一致（前后端同一信封·单一口径）');

  // 单一可信来源：编码器绝不主动往信封写 subtitles（字幕＝text 轨片段·只在 tracks 存一份·subtitles 仅作解码兼容的保留字段）
  const toBlock = fe.slice(fe.indexOf('export function toProjectContent'), fe.indexOf('export function fromProjectContent'));
  assert.ok(toBlock.length > 0, 'toProjectContent 必须在 fromProjectContent 之前定义');
  assert.ok(!/subtitles\s*:/.test(toBlock), 'toProjectContent 绝不写 subtitles（字幕单一可信来源在 tracks·防重复存两份对不上）');
});

test('视频创作台·没录到声音「为什么」判因：真录到了不提醒·压根没开/共享单窗口/开了声没抓到 各给对症原因（绝不一律冤枉「你没开系统声音」）', async () => {
  // 为什么这条要红着守：老提示一律说「你没开系统音频」，可用户真机是「共享了系统声音却被误报没录到」——那是假话。
  //   把「为什么」判出来（纯核 classifyAudioMiss），界面才能给对的那句话：共享单窗口→改共享整屏/标签页；开了声没抓到→弹窗里那个独立「分享音频」勾没勾；压根没开→下次记得开。
  const { classifyAudioMiss } = await import('../../frontend/src/utils/recaudio.js');

  // 真录到了音频轨→恒空串（不提醒），不管当时勾没勾、共享的是啥
  assert.strictEqual(classifyAudioMiss({ hasAudioTrack: true, wantedSystemAudio: false, wantedMic: false, surface: '' }), '', '真录到了声音→空串·不提醒');
  assert.strictEqual(classifyAudioMiss({ hasAudioTrack: true, wantedSystemAudio: true, wantedMic: true, surface: 'window' }), '', '真录到了→即便共享单窗口也不提醒（有声就是有声）');

  // 没录到、且压根没请求任何声音（既没勾麦克风也没勾系统声）→ none-requested
  assert.strictEqual(classifyAudioMiss({ hasAudioTrack: false, wantedSystemAudio: false, wantedMic: false, surface: 'monitor' }), 'none-requested', '没录到且啥都没勾→none-requested（下次记得开）');

  // 想录系统声、却共享了「某个窗口」→ window-share（浏览器抓不到单窗口的声）
  assert.strictEqual(classifyAudioMiss({ hasAudioTrack: false, wantedSystemAudio: true, wantedMic: false, surface: 'window' }), 'window-share', '要系统声却共享单窗口→window-share（改共享整屏/标签页）');

  // 开了声、共享面也支持（整屏/标签页），可浏览器没把声给过来→ not-captured（多半弹窗里那个独立「分享音频」勾没勾）
  assert.strictEqual(classifyAudioMiss({ hasAudioTrack: false, wantedSystemAudio: true, wantedMic: false, surface: 'monitor' }), 'not-captured', '要系统声·共享整屏·却没抓到→not-captured（那个「分享音频」勾没勾）');
  assert.strictEqual(classifyAudioMiss({ hasAudioTrack: false, wantedSystemAudio: true, wantedMic: false, surface: 'browser' }), 'not-captured', '共享标签页却没抓到→not-captured');
  // 只勾了麦克风没录到（共享面无关，麦克风被拦/没授权）→ not-captured
  assert.strictEqual(classifyAudioMiss({ hasAudioTrack: false, wantedSystemAudio: false, wantedMic: true, surface: 'window' }), 'not-captured', '只录麦克风没录到→not-captured（麦克风被拦·与共享面无关）');
});

test('视频创作台·刚录完这段「存得住吗」判定 persistableSourceUrl：优先认「我的录像」同源地址·blob:/data: 一次性地址一律不认（存了下次打不开）', async () => {
  // 为什么：刚录完先走一次性 blob: 播放地址（关掉就失效·存进工程下次打不开画面）——但这段正后台存进「我的录像」，拿到同源地址就该优先认它、解除「未保存」拦截。
  const { persistableSourceUrl } = await import('../../frontend/src/utils/studio-project-doc.js');

  // 有可持久的「我的录像」同源地址→优先认它（哪怕播放地址还是 blob:）
  assert.strictEqual(persistableSourceUrl('blob:xyz', '/api/studio/recordings/a.webm'), '/api/studio/recordings/a.webm', 'blob 播放地址 + 有同源存盘地址→认存盘地址（能保存工程）');
  assert.strictEqual(persistableSourceUrl('data:video/webm;base64,AAA', 'https://cdn/x.mp4'), 'https://cdn/x.mp4', 'data 播放地址 + 网络地址→认网络地址');
  // 没有存盘地址、但播放地址本身就可持久（打开的存档工程/网络素材）→ 认播放地址
  assert.strictEqual(persistableSourceUrl('/api/studio/recordings/b.webm'), '/api/studio/recordings/b.webm', '播放地址本就可持久→认它（无需存盘地址）');
  // 播放地址是一次性、又没拿到存盘地址→空串（界面据此如实拦「本机文件·未保存」）
  assert.strictEqual(persistableSourceUrl('blob:xyz'), '', 'blob 播放地址 + 没存盘地址→空串（如实拦·别存出打不开的工程）');
  assert.strictEqual(persistableSourceUrl('blob:xyz', 'blob:another'), '', '存盘地址也是 blob:（异常）→照样不认·空串');
  assert.strictEqual(persistableSourceUrl(''), '', '啥都没有→空串');
});

test('视频创作台·录制到剪辑器全链把「缺声原因＋刚录完正在存盘」如实带进去：面板判因→传参→剪辑器据此给对症提示/解除「未保存」拦截（改坏任一环这条先红）', () => {
  // 为什么这条守全链：纯核判对了，还得真把原因和「正在存盘」这两条如实一路传进剪辑器，界面才用得上；任一环被静默改断，用户又会撞回「共享了声音却被误报没录到」「刚录完却说本机文件·未保存」。
  const panelSrc = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const editorSrc = readStudioEditorSrc().replace(/\r\n/g, '\n');

  // 面板：从纯核判因、双轨/单轨两条录制路径都判、进剪辑器时如实带上原因
  assert.ok(/classifyAudioMiss/.test(panelSrc), '面板用 classifyAudioMiss 判「没录到声音」的原因');
  assert.ok(/recSurfaceRaw\.value = st\?\.displaySurface/.test(panelSrc), '面板存下共享面原值（monitor/window/browser）供判因（共享单窗口抓不到声）');
  assert.strictEqual((panelSrc.match(/recAudioMiss\.value = classifyAudioMiss\(/g) || []).length, 2, '双轨与单轨两条录制路径都要判缺声原因（各一处）');
  assert.ok(/editorAudioMiss\.value = recAudioMiss\.value/.test(panelSrc), '进剪辑器时把缺声原因如实带进去（editorAudioMiss ← recAudioMiss）');
  // 打开本机文件 / 捞回底稿 → 原因未知，一律置空走中性说法（绝不套用录制时那句冤枉人）
  assert.ok(/recAudioMiss\.value = '';[^\n]*捞回/.test(panelSrc), '捞回的异常中断底稿：缺声原因无从得知→置空（中性口径·不瞎判）');
  assert.strictEqual((panelSrc.match(/editorAudioMiss\.value = '';/g) || []).length, 2, '打开本机文件、编辑存盘录像两条：缺声原因置空（不套用录制时的话）');
  // 刚录完正在后台存进「我的录像」：面板标 persisting、存好回填同源地址、换源令牌防串源
  assert.ok(/editorPersisting\.value = true/.test(panelSrc), '进剪辑器先标「正在后台存进我的录像」（persisting=true）');
  assert.ok(/const token = editorSourceToken/.test(panelSrc), '自动存盘前记下换源令牌（存回来时比对·防上一段地址串进下一段）');
  assert.ok(/if \(token === editorSourceToken\) \{ editorPersistUrl\.value = saved\.url/.test(panelSrc), '存好且仍是同一段→回填「我的录像」同源地址，解除「未保存」拦截');
  // 三个新参传给剪辑器
  assert.ok(/:persist-url="editorPersistUrl"/.test(panelSrc), '把「我的录像」同源地址传给剪辑器（:persist-url）');
  assert.ok(/:persisting="editorPersisting"/.test(panelSrc), '把「正在存盘」状态传给剪辑器（:persisting）');
  assert.ok(/:audio-miss-reason="editorAudioMiss"/.test(panelSrc), '把缺声原因传给剪辑器（:audio-miss-reason）');

  // 剪辑器：收三参、据原因给对症后半句、据同源地址判「存得住」、打开存档/本机文件时重置为中性
  assert.ok(/audioMissReason\?: string/.test(editorSrc), '剪辑器声明接收 audioMissReason');
  assert.ok(/persistUrl\?: string/.test(editorSrc) && /persisting\?: boolean/.test(editorSrc), '剪辑器声明接收 persistUrl / persisting');
  assert.ok(/persistableSourceUrl\(activeSrcUrl\.value \|\| '', activePersistUrl\.value\)/.test(editorSrc), '剪辑器据 persistableSourceUrl 判「这段存得住吗」（认同源地址·不认 blob:/data:）');
  for (const reason of ['none-requested', 'window-share', 'not-captured']) {
    assert.ok(editorSrc.includes(`case '${reason}':`), `剪辑器为原因「${reason}」备了专门那句对症提示`);
  }
  assert.ok(/props\.persisting[\s\S]{0,120}正在保存到“我的录像”/.test(editorSrc), '保存被拦时·若正在存盘→提示「正在保存到我的录像·请稍后再保存工程」而非误报「本机文件」');
  assert.ok(/activeAudioMiss\.value = '';[^\n]*中性/.test(editorSrc), '打开存档工程→缺声原因重置为中性（不套用录制时那句冤枉人）');
});

// —— 剪辑器 2026-07-20 四连修（用户真机反馈·前后端+引擎同批）——
//   ① 圆形画中画拉伸变形（「横向变窄竖向变长」）：病根＝预览把**视频**叠加层的 crop 完全忽略（裁剪视口只接图片·视频落 objectFit:fill 全幅拉伸）；
//      修＝裁剪视口推广到一切带有效裁剪的叠加层 + 圆形无显式裁时自动居中方形裁（预览 circleAutoCrop / 引擎 min(iw,ih) 表达式·同一口径·老工程一并救回）。
//   ② 「适应」按钮被 16 px/s 下限卡住（97.7 秒的片都铺不满窗口冒出横向滚动条·「哪怕再长的视频都要一眼能看到全部轨道的素材」）：
//      修＝撤下限（MIN_PX_PER_SEC=0.05·10 小时的片也只要 1800px）+ 刻度步长扩展（rulerStepSec·秒→分→时）+ 缩放值绝不 round 成 0/15.3 截 15。
//   ③ 字幕标点清洗（「所有添加、批量添加和一键自动字幕，中间的标点符号都替换成空格，结尾的直接删掉」）：
//      修＝cleanSubtitleText 统一落 addSubtitleTrack 建轨（批量/一键自动/智能剪辑 ASR 三路口径）+ applyText 手动落定——小数点（1.5倍）特意保护。
//   ④ 玻璃边框导出后看不见（+70 亮度 7px 环在浅色内容上饱和不可见·真渲染实证）：
//      修＝双层环（近白亮核 lum=245·cb/cr=128 + 内侧磨砂带 +60·环宽随短边 2.2%）+ 矩形描边随框短边比例化（真渲染像素验证见引擎 test_screencut 两条组合测试）。
test('剪辑器四连修：圆形自动方形裁+视频裁剪视口 / 适应一眼看全长片 / 字幕标点清洗 / 玻璃边框加强', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  const editor = readStudioEditorSrc();
  const engine = readScreencutSrc(); // 合并读（圆形自动方形裁已迁 screencutfilters）

  // ① 圆形拉伸：circleAutoCrop 纯函数真跑（与点圆形自动裁/引擎表达式同一口径）
  const cac = T.circleAutoCrop as (w: number, h: number) => { x: number; y: number; w: number; h: number } | null;
  const sq = cac(1280, 720);
  assert.ok(sq && Math.abs(sq.x - 0.21875) < 1e-6 && Math.abs(sq.w - 0.5625) < 1e-6 && sq.y === 0 && sq.h === 1, `1280×720 居中方形裁（裁左右各 28.1%）·实得 ${JSON.stringify(sq)}`);
  const sqV = cac(720, 1280);
  assert.ok(sqV && sqV.x === 0 && sqV.w === 1 && Math.abs(sqV.y - 0.21875) < 1e-6 && Math.abs(sqV.h - 0.5625) < 1e-6, '720×1280 竖版裁上下');
  assert.strictEqual(cac(720, 720), null, '方形素材不裁');
  assert.strictEqual(cac(0, 720), null, '素材尺寸未知不裁（维持原样·绝不瞎裁）');
  // 接线：预览 effCrop＝显式裁 ?? 圆形自动裁；裁剪视口不再只接图片；模板裁分支里视频照常注册/同步取帧
  assert.ok(/const effCrop = o\.crop \?\? \(o\.shape === 'circle' \? circleAutoCrop\(o\.matW, o\.matH\) : null\)/.test(editor), '预览：圆形无显式裁→circleAutoCrop 自动方形裁（与引擎同口径·所见即所得）');
  assert.ok(/if \(effCrop\) \{/.test(editor) && !/if \(o\.kind === 'image' && o\.crop\)/.test(editor), '裁剪视口渲染绝不只接图片（视频带 crop 也走视口——拉伸病根已除）');
  const cropTpl = (editor.match(/v-if="ov\.cropWrap && ov\.id !== cropMode"[\s\S]*?<\/template>/) || [''])[0];
  assert.ok(cropTpl.includes('<video') && cropTpl.includes('registerOverlayEl') && cropTpl.includes('syncPreviewMedia') && cropTpl.includes('se-crop-vp'), '裁剪视口里视频照常注册元素/跟随播放头取帧');
  // 引擎兜底：圆形无 crop → min(iw,ih) 表达式自动裁 + decrease 等比装框（前端导出计划即便不带 crop 也救得回）
  assert.ok(engine.includes(`elif shp == "circle":`) && engine.includes(`crop=w='min(iw,ih)':h='min(iw,ih)':x='(iw-min(iw,ih))/2':y='(ih-min(iw,ih))/2'`), '引擎：圆形无显式裁→自动居中方形裁（老工程一并救回）');
  assert.ok(/if \(crop_src is not None or auto_sq\) else/.test(engine), '引擎：自动裁后走 decrease 等比装框（绝不 fill 拉伸）');

  // ② 适应按钮：fitPxPerSec / rulerStepSec 纯函数真跑
  const fit = T.fitPxPerSec as (availPx: number, totalSec: number) => number;
  assert.ok(fit(1600, 97.7) > 16 && Math.abs(fit(1600, 97.7) - 1600 / 97.7) < 1e-9, '97.7 秒的片：算出 ≈16.4·绝不被 16 下限夹住（用户的真机场景）');
  assert.ok(Math.abs(fit(1600, 600) - 1600 / 600) < 1e-9, '10 分钟的片：≈2.7 px/s 一眼看全');
  assert.strictEqual(fit(1600, 36000), 0.05, '10 小时的片：夹到下限 0.05（1800px·仍能全览）');
  assert.strictEqual(fit(1600, 1), 400, '超短片：夹到上限 400');
  assert.strictEqual(fit(0, 10), 80, '可视宽量不出→兜底 80（绝不产 NaN/0 压塌时间线）');
  const stepOf = T.rulerStepSec as (pps: number) => number;
  assert.strictEqual(stepOf(120), 1, 'pps≥120→1 秒格（与旧版一致）');
  assert.strictEqual(stepOf(80), 2, 'pps 60~119→2 秒格（与旧版一致）');
  assert.strictEqual(stepOf(30), 5, 'pps 30~59→5 秒格（与旧版一致）');
  assert.strictEqual(stepOf(16), 10, 'pps≥16 档位与旧版逐字节一致（零回归）');
  assert.strictEqual(stepOf(3), 60, '低倍率：步长到分钟级（刻度间隔 ≥120px 才看得清）');
  assert.strictEqual(stepOf(0.05), 3600, '极限长片：步长到小时级（10 小时的片刻度也疏朗）');
  // 接线：zoomFit 走 fitPxPerSec·不 round；滚轮/±按钮用 MIN_PX_PER_SEC 下限；刻度尺走 rulerStepSec
  assert.ok(/pxPerSec\.value = fitPxPerSec\(avail, total\)/.test(editor), 'zoomFit 必须走 fitPxPerSec（不 round·再长的片正好铺满）');
  assert.ok(!/Math\.max\(16, Math\.min\(400/.test(editor), '缩放链绝不残留 16 px/s 硬下限（病根串）');
  assert.ok(/const step = rulerStepSec\(pxPerSec\.value\)/.test(editor), '刻度尺步长必须走 rulerStepSec（低倍率扩到分/时级）');
  assert.ok(/pxPerSec < 10 \? pxPerSec\.toFixed\(1\) : Math\.round\(pxPerSec\)/.test(editor), '低倍率缩放值显示一位小数（2.7 px/s·绝不显示 0/3 糊弄）');

  // ③ 字幕标点清洗：cleanSubtitleText 纯函数真跑（中间标点→空格·结尾标点删除·小数点保护·多行结构保留）
  const clean = T.cleanSubtitleText as (t: string) => string;
  assert.strictEqual(clean('测试，我们先新建一个。'), '测试 我们先新建一个', '中间逗号→空格·结尾句号直接删');
  assert.strictEqual(clean('你好,world!'), '你好 world', '英文逗号/叹号同款');
  assert.strictEqual(clean('多标点……测试！？'), '多标点 测试', '连续标点收成一个空格·结尾标点串删净');
  assert.strictEqual(clean('1.5倍速，版本2.0。'), '1.5倍速 版本2.0', '数字间小数点是数不是句读·特意保留');
  assert.strictEqual(clean('……'), '', '纯标点整句洗空（上层据此丢空段·绝不建空字幕）');
  assert.strictEqual(clean('第一行，甲。\n第二行：乙？'), '第一行 甲\n第二行 乙', '多行字幕的行结构保留');
  // addSubtitleTrack 建轨真跑：批量添加/一键自动字幕（ASR）汇到这一个入口·标点统一洗净
  const addSub = T.addSubtitleTrack as (p: unknown, cues: Array<{ start: number; end: number; text: string }>) => { project: { tracks: Array<{ clips: Array<{ text?: string }> }> }; trackId: string };
  const built = addSub({ canvas: { width: 1920, height: 1080, background: '#000' }, tracks: [] }, [
    { start: 0, end: 2, text: '大家好，我是小王。' },
    { start: 2, end: 4, text: '今天讲三件事：第一，目标！' },
  ]);
  assert.strictEqual(built.project.tracks[0].clips[0].text, '大家好 我是小王', '一键自动字幕（ASR 逐句）进轨前标点已洗');
  assert.strictEqual(built.project.tracks[0].clips[1].text, '今天讲三件事 第一 目标', '批量添加进轨前标点已洗（冒号/逗号/叹号全净）');
  // 手动编辑绝不洗（用户 2026-07-22 明令：清洗只针对自动生成的字幕；人工加的标点不被洗成空格、改完不被「洗回去」）
  assert.ok(/function applyText\(raw: string\) \{\s*const id = selectedClipId\.value;\s*if \(!id\) return;\s*commit\(setClipText\(project\.value, id, raw\)\)/.test(editor),
    'applyText 必须原样落定人工文本（绝不再过 cleanSubtitleText——人工加的标点不许被洗）');
  assert.ok(!/setClipText\(project\.value, id, cleanSubtitleText/.test(editor), '手动改字幕绝不再过标点清洗（那是「改完又回去」的病根）');
  // 断句仍在清洗之前（批量添加靠标点断句·绝不能先洗后断）
  const batchFn = (editor.match(/function addAllSubtitles\(\)[\s\S]*?\n\}/) || [''])[0];
  assert.ok(batchFn.indexOf('splitScriptIntoCues(script, total)') < batchFn.indexOf('addSubtitleTrack(project.value, cues)'), '批量添加：先断句（靠标点）后建轨（洗净）——顺序绝不能反');

  // ④ 玻璃边框加强+呼吸（真渲染像素验证在引擎 test_screencut·这里钉源码防回潮）
  assert.ok(engine.includes('max(2,{min_dim}*0.006)') && !engine.includes('min(W,H)*0.022'), '玻璃高光棱线宽对齐预览 2px（用户「导出的玻璃边框要比视频预览的边框宽好多」·预览亮环仅 2px·旧 2.2% 短边比例环在 400px 框上 ≈10px 宽出 5 倍）');
  assert.ok(engine.includes('def _glass_facet_lcb(') && engine.includes('max(lum(X,Y)-('), '玻璃边必须是「刻面三层」：高光棱线+内侧深色勾线（明暗相衬棱线才立体·用户「质感和高级感」）');
  assert.ok(engine.includes('cb(X,Y)*0.72+35.8'), '磨砂带色度 28% 拉向中性＝牛奶玻璃质感（绝非整片泛白的糊·用户「不要看起来模糊不清」）');
  assert.ok(engine.includes('min(W,H)*0.042') && engine.includes('inset = "min(W,H)*0.0614"'), '光晕宽度与内容内缩必须分开两个变量（收紧光晕防糊·绝不能再用光晕宽当内容边距把光晕烧进内容区）');
  assert.ok(engine.includes('alpha(X/SW,Y/SH)') && engine.includes('X/SW-W/SW/2'), 'geq 位置条件必须按 SW/SH 归一——色度面只有一半分辨率·裸 alpha(X,Y)/X/W 会错位（真机坑：内容区染出大灰斑）');
  assert.ok(engine.includes('max(1,({rn})-({d}))'), '圆角亮环走「形内减内缩形」（角半径随内缩收窄·钳 ≥1 防小框负半径；旧式 r+bd 边带会把顶/底整条 ≈15% 短边高区域全刷亮·一并根治）');
  assert.ok(engine.includes('sin(6.2831853*T/3.2)'), '导出亮环随帧时间 T 按 3.2s 周期呼吸（用户「导出的视频没有预览的呼吸效果」·与预览 se-glass-flow 同节奏）');
  // 高光是否溢出视频亮度范围由 Python 侧验证真实滤镜输出的表达式。
  assert.ok(engine.includes('pulse = f"0.7+0.2*'), '光晕浓度呼吸收敛到 0.5↔0.9（用户「呼吸的效果幅度小一些」·原 0.2↔0.9 摆动 4.5 倍太猛烈）');
  assert.ok(!engine.includes('color=white@0.85:t='), '矩形玻璃描边不再走静态 drawbox（静态做不了呼吸·已整体改 geq）');
  assert.ok(/def _glass_rect_f\(\)/.test(engine) && engine.includes('min(min(X/SW,W/SW-1-X/SW),min(Y/SH,H/SH-1-Y/SH))'), '矩形玻璃描边改走 geq 贴边环（环厚随框短边比例化·坐标按 SW/SH 归一·alpha 原样保留）');
  // ⑤ 形外柔光晕（用户 2026-07-20「还是没有预览的效果」——预览 box-shadow 溢出形外·导出此前只有贴形亮环没有形外光晕）
  assert.ok(/def _glass_glow_f\(shape/.test(engine), '玻璃边框必须有 _glass_glow_f 形外光晕生成函数（预览同款柔和光晕）');
  assert.ok(engine.includes("pad=w='iw+") && engine.includes('color=black@0'), '光晕前先 pad 透明边（选项值单引号护住 min() 逗号·不引住会被滤镜解析器当分隔符拒整图）');
  assert.ok(engine.includes('ac = "gt(alpha(X/SW,Y/SH),0)"'), '光晕只写在 alpha==0 的形外区域（内容与亮环绝不被盖·alpha 采样按 SW/SH 归一防色度面错位）');
  assert.ok(engine.includes('glow_f = _glass_glow_f(shp) if brd else ""'), 'build_overlay_chain 必须把光晕串进滤镜链（有边框才垫边发光）');
  assert.ok(engine.includes('pow(max(0,1-'), '光晕贴形最亮向外 pow 渐淡（预览 box-shadow 同款衰减）');
  assert.ok(engine.includes('sqrt(pow(max(') && engine.includes('abs(X-W/2)'), '圆角光晕走到圆角轮廓的精确距离（SDF·绝不按到方角的切比雪夫距离烧出大白角块）');
  assert.ok(engine.includes('H-1-Y))/6'), '光晕带帧缘 6px 淡出（角区光晕接近垫边帧缘·淡出到 0 绝不留直角硬切边）');
});

test('剪辑器批次：素材右键下载/删除 + 录屏创作弹窗收编封面海报 + 剪辑器智能封面上轨占首1秒 + 海报可下载（用户 2026-07-20）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  const editor = readStudioEditorSrc();
  const panel = fs.readFileSync(new URL('../../frontend/src/components/StudioPanel.vue', import.meta.url), 'utf8');
  const routes = fs.readFileSync(new URL('../../backend/src/studio/routes.ts', import.meta.url), 'utf8');
  const engineCli = readCliSrc();
  const engineStudio = readStudioCoreSrc();

  // ① 素材卡右键菜单＝下载 + 删除（删除为既有·下载新增——导入的 blob 原件与生成的同源媒体都能下）
  assert.ok(/@click="downloadMaterialFromMenu"[^\n]*><LineIcon name="download" \/>下载素材<\/button>/.test(editor) && /function downloadMaterialFromMenu/.test(editor), '素材右键菜单必须有「下载素材」（用户「导入的素材可以右键下载和删除」）');
  assert.ok(/a\.download = `\$\{base\}\.\$\{ext\}`/.test(editor), '下载文件名＝素材名+按地址/类型认出的扩展名（绝不叠出 a.png.png）');
  assert.ok(/@click="deleteMaterialFromMenu"[^\n]*><LineIcon name="trash" \/>删除素材<\/button>/.test(editor), '右键菜单删除项仍在（连带删引用片段·可撤销·零回归）');

  // ② 录屏创作弹窗：智能封面/智能海报两个页签已收编（封面搬进剪辑器·海报剪辑器里已有）——页签/表单/死代码全清
  assert.ok(!/tab === 'cover'|tab === 'poster'/.test(panel), '弹窗不再有封面/海报页签');
  assert.ok(!/genCover|genPoster|coverTitle|posterTitle/.test(panel), '弹窗封面/海报表单与状态已清死代码（5g·删本体不留壳）');
  assert.ok(!/studioCover|studioPoster|studioImageUrl/.test(panel), '弹窗不再引封面/海报 API');
  assert.ok(/type Tab = 'record' \| 'subtitle' \| 'textvideo'/.test(panel), '页签类型只剩 录制/录音转字幕/图文成片');

  // ③ 剪辑器「智能封面」全链：字幕(无字幕→ASR 转写)+知识库/记忆→生图→落媒体库→上轨占首 1 秒→可下载
  assert.ok(/function makeSmartCover/.test(editor) && /智能封面/.test(editor), '剪辑器画布属性区必须有「智能封面」按钮');
  assert.ok(/text = gatherSubtitleText\(\)[\s\S]{0,400}transcribeMainAudioForPoster/.test(editor), '文字来源＝轨道全部字幕优先·没有字幕就转录视频讲解（与海报同一条先后顺序）');
  assert.ok(/studioCover\(\{ title, summary: text, aspect \}\)/.test(editor), '封面请求带完整字幕全文（引擎通读全文凝练标题）');
  assert.ok(/studioUploadMaterial\(blob, img\?\.mime \|\| 'image\/png'\)/.test(editor), '封面图先落媒体库换同源地址（上轨进导出+跨会话可下载）');
  assert.ok(/commit\(prependCoverOnLogoTrack\(project\.value, logoTrack\?\.id \?\? null, m\.id, 1\)\)/.test(editor), '封面上轨＝prependCoverOnLogoTrack 落 LOGO 轨（用户 2026-07-22：封面不放桌面录像轨·不陪绑裱衬底/重影 LOGO）');
  // 后端：封面的 context 装配（知识库/记忆/技能）与海报同路（此前只有海报走）
  assert.ok(routes.includes("subcmd === 'studio-poster' || subcmd === 'studio-cover'"), '后端：智能封面也装配知识库/记忆/技能 context + 当前对话模型（用户「再参考知识库/记忆」）');
  // 引擎：封面创意提炼（对话模型通读全部字幕凝练主标题+创意方向·提炼失败退回截取要点绝不挡出图）
  assert.ok(engineCli.includes('studio.build_cover_brief_user(') && engineCli.includes('studio.COVER_BRIEF_SYSTEM'), '引擎：封面走对话模型提炼（与海报同一路）');
  assert.ok(engineStudio.includes('COVER_BRIEF_SYSTEM') && engineStudio.includes('def build_cover_brief_user('), '引擎：封面提炼协议与 user 拼装齐备');
  assert.ok(engineStudio.includes('account_ref: str = ""'), 'build_cover_prompt 带 account_ref 创意方向（空串零回归）');
  // 时间线纯核：prependCoverOnLogoTrack＝**所有轨整体后移 1 秒**（开头空出 1 秒＝成片前接封面真效果）+ 满画布封面插 LOGO 轨 [0,1)（没 LOGO 轨新建叠加轨）
  const p0 = T.createProject(1920, 1080);
  const t1 = T.addTrack(p0, 'video');
  let pr = T.addClip(t1.project, t1.trackId, { id: 'a', materialId: 'mv', start: 0, duration: 8, inPoint: 0 });
  const t2 = T.addTrack(pr, 'video');
  pr = T.addClip(t2.project, t2.trackId, { id: 'lg', materialId: 'logo', start: 0, duration: 8, inPoint: 0 });
  const t3 = T.addTrack(pr, 'text');
  pr = T.addClip(t3.project, t3.trackId, { id: 's', materialId: '', start: 2, duration: 3, inPoint: 0, text: '字幕' });
  const covered = T.prependCoverOnLogoTrack(pr, t2.trackId, 'mcover', 1);
  const vts = covered.tracks.filter((tr) => tr.kind === 'video');
  assert.strictEqual(vts[0].clips[0].start, 1, '★底轨视频段整体后移 1 秒（开头空出 1 秒给封面）');
  assert.strictEqual(vts[1].clips[0].materialId, 'mcover', '封面落在 LOGO 轨最开头');
  assert.strictEqual(vts[1].clips[0].duration, 1, '封面占 1 秒');
  assert.deepStrictEqual(vts[1].clips[0].box, { x: 0, y: 0, w: 1, h: 1 }, '封面满画布框（盖住开头 1 秒）');
  assert.strictEqual(vts[1].clips[1].start, 1, 'LOGO 图后移 1 秒（封面已自带 LOGO·不再俩 LOGO 同画面）');
  const tt2 = covered.tracks.find((tr) => tr.kind === 'text')!;
  assert.strictEqual(tt2.clips[0].start, 3, '★字幕轨同步后移 1 秒（与视频对齐不变）');
  const empty = T.prependCoverOnLogoTrack(T.createProject(1280, 720), null, 'mc', 1);
  assert.strictEqual(empty.tracks.filter((tr) => tr.kind === 'video').length, 1, '没有 LOGO 轨→新建一条叠加轨放封面');
  // 预览：底轨静图片段由 <img> 层显示 + 播放推进交尾段同款定时时钟（绝不把图塞进 <video> 黑屏卡死）
  assert.ok(/se-preview-baseimg/.test(editor) && /baseImageFrame/.test(editor), '预览：底轨静图片段由 se-preview-baseimg 层显示');
  assert.ok(/const f = baseVideoFrameAt\(project\.value, playhead\.value\);\s*\n?\s*if \(f && !isImageBaseClip\(f\.clip\)\)/.test(editor), '起播判定：底轨是静图片段→交定时时钟（不当视频播）');
  assert.ok(/if \(hit && isImageBaseClip\(hit\.clip\)\) \{ enterTailClock\(\); return; \}/.test(editor), '尾段交回底轨撞上静图片段→继续定时时钟');
  assert.ok((editor.match(/isImageBaseClip\(f2\.clip\)/g) || []).length >= 3, '跨段续放/预换班对静图片段都有特判（绝不预装/不 seek 静图进 <video>）');
  // 导出：底轨含静图→强制走合成路（-loop 成定长视频流）；多素材拼接路不带 imageSources 会把图读成一帧就断
  assert.ok(/const baseHasImage = comp\.segments\.some/.test(editor) && /\|\| baseHasImage/.test(editor), '导出：底轨含静图片段必走合成路');
  // ④ 智能海报生成后落媒体库 + 下载链接（重开的老工程同源海报也能下）
  assert.ok(/posterDlUrl/.test(editor) && /studioUploadMaterial\(blob, img\?\.mime \|\| 'image\/png'\)/.test(editor), '智能海报生成即落媒体库（跨会话可下载·用户「生成的海报也可以下载」）');
  assert.ok(/:download="posterDlUrl\.name"/.test(editor), '海报按钮旁有「下载」链接');
});

test('录制完进剪辑器出厂默认：竖版画布＋摄像头圆形玻璃边框上方居中（用户 2026-07-21）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  const editor = readStudioEditorSrc();

  // ① 出厂默认竖屏：buildProject 用与「竖版/竖屏」开关同一条换算路（canvasPresetSize+canvasTierForKindSwitch·竖版默认 2K）+ 模糊铺满（与 toggleVertical 一致）——只在新录制进台时铺
  const bp = (editor.match(/function buildProject\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(/canvasTierForKindSwitch\('portrait', 'source', activeCanvasRes\.value\)/.test(bp), '出厂竖屏与取向按钮组同一清晰度换算（竖版默认 2K·单一可信来源）');
  assert.ok(/setCanvas\(p, dSize\.width, dSize\.height, 'blur'\)/.test(bp), '出厂竖版画布 + 模糊铺满（与「竖屏」开关同一观感）');
  // ② 摄像头小窗出厂默认：圆形 + 玻璃边框 + 上方居中
  assert.ok(/setClipShape\(p, 'clip-cam', 'circle'\)/.test(bp), '摄像头片段出厂默认圆形');
  assert.ok(/setClipBorder\(p, 'clip-cam', 'glass'\)/.test(bp), '摄像头片段出厂默认玻璃边框');
  assert.ok(/pipTopCenterBox\(p\.canvas\.width, p\.canvas\.height\)/.test(bp), '摄像头片段出厂默认上方居中（pipTopCenterBox·竖版画布尺寸来自出厂画布）');
  // ③ pipTopCenterBox 纯函数真跑：上方居中 + 像素正方形（配圆形才是正圆）
  const box = T.pipTopCenterBox(1440, 2560);
  assert.ok(Math.abs(box.w * 1440 - box.h * 2560) < 1e-9, `竖版画布上归一框像素必须正方（圆才不椭）·实得 ${JSON.stringify(box)}`);
  assert.ok(Math.abs(box.x + box.w / 2 - 0.5) < 1e-9, '横向必须居中');
  assert.ok(box.y >= 0 && box.y <= 0.12, '顶边留小边距（上方偏下·不顶死也不飘远）');
  assert.ok(box.w >= 0.2 && box.w <= 0.35, '小窗宽占画布两成半上下（解说头像不喧宾夺主）');
  const boxL = T.pipTopCenterBox(2560, 1440);
  assert.ok(Math.abs(boxL.w * 2560 - boxL.h * 1440) < 1e-9, '横版画布上同样像素正方');
  const bad = T.pipTopCenterBox(0, 0);
  assert.ok(bad.w > 0 && bad.h > 0, '画布非法→兜底仍是合法小窗（绝不产 NaN）');
});

test('智能封面/海报生图带写实摄影铁律：真实照片质感·排除 AI 感与动画感（用户 2026-07-21）', () => {
  const stu = readStudioCoreSrc();
  assert.ok(/PHOTO_REAL_CLAUSE = \(/.test(stu), '必须有统一的写实摄影铁律常量 PHOTO_REAL_CLAUSE（封面/海报共用·同一逻辑只留一处）');
  assert.ok(stu.includes('真实照片') && stu.includes('手机随手拍下'), '铁律须导向「真实照片·手机实拍」的质感');
  assert.ok(stu.includes('AI 生成感') && stu.includes('动画感') && stu.includes('CG'), '铁律须明令排除 AI 生成感/动画感/3D 渲染 CG');
  const coverFn = (stu.match(/def build_cover_prompt\([\s\S]*?return body \+ _brand_clause\(\)/) || [''])[0];
  assert.ok(coverFn.includes('PHOTO_REAL_CLAUSE'), '封面生图提示词必须带写实摄影铁律');
  const posterFn = (stu.match(/def build_poster_prompt\([\s\S]*?return body \+ _brand_clause\(\)/) || [''])[0];
  assert.ok(posterFn.includes('PHOTO_REAL_CLAUSE'), '海报生图提示词必须带写实摄影铁律');
  assert.ok(/COVER_BRIEF_SYSTEM = \([\s\S]*?真实摄影/.test(stu) && /POSTER_BRIEF_SYSTEM = \([\s\S]*?真实摄影/.test(stu), '封面/海报的创意提炼协议同样须走真实摄影路线（创意方向本身就不能是 AI 感/动画感）');
  const illFn = (stu.match(/def build_illustrate_prompt\([\s\S]*?return body/) || [''])[0];
  assert.ok(illFn.includes('PHOTO_REAL_CLAUSE'), '字幕一键配图提示词必须带写实摄影铁律（用户「为这句配图，也要真实照片的质感」）');
});

test('抖音评论确定性抓取器：摸清接口→游标翻页全量→按 id 去重→逐视频落 md→汇总（用户 2026-07-21「先让浏览器把接口拿到，像批量整理知识库一样逐视频存 md 再汇总」）', async () => {
  const D = await import('../src/browser/dycrawl.js') as any;
  const routes = fs.readFileSync(new URL('../src/browser/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const tools = readEngineToolsSrc();

  // ① 纯函数真跑：归一化 / 按 id 去重 / 逐视频 md / 汇总 / 接口模板提炼 / 文件名安全
  const c1 = D.dyNormalizeComment({ cid: 'c1', text: '讲得好', digg_count: 5, create_time: 1753000000, reply_comment_total: 2, user: { nickname: '小明' } });
  assert.strictEqual(c1.cid, 'c1');
  assert.strictEqual(c1.nickname, '小明');
  assert.strictEqual(c1.replyTotal, 2);
  assert.strictEqual(D.dyNormalizeComment({ cid: 'x', text: '' }), null, '空评论（被删占位）跳过');
  const dup = D.dyDedupe([c1, { ...c1 }, { ...c1, cid: 'c2', text: '沙发', replies: [{ cid: 'r1', nickname: 'a', text: '顶', digg: 0, time: '', replyTotal: 0, replies: [] }, { cid: 'r1', nickname: 'a', text: '顶', digg: 0, time: '', replyTotal: 0, replies: [] }] }]);
  assert.strictEqual(dup.length, 2, '同一 cid 重复出现必须只留一条（旧整行哈希换格式就重复的病根根治）');
  assert.strictEqual(dup[1].replies.length, 1, '二级回复同样按 cid 去重');
  const md = D.dyVideoMarkdown({ awemeId: 'v1', title: '第一条视频', commentCount: 3 }, dup);
  assert.ok(md.includes('# 第一条视频') && md.includes('**小明**：讲得好'), '逐视频 md 含标题与评论');
  assert.ok(md.includes('赞 5'), 'md 带赞数');
  const tpl = D.dyTemplateFromCaptured('https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=123&cursor=0&count=20&X-Bogus=sig&msToken=tok&device_platform=webapp');
  assert.strictEqual(tpl.apiPath, '/aweme/v1/web/comment/list/');
  assert.strictEqual(tpl.params['X-Bogus'], undefined, '签名类参数必须丢（同源 fetch 自带登录 cookie·无需破解签名）');
  assert.strictEqual(tpl.params.msToken, undefined);
  assert.strictEqual(tpl.params.device_platform, 'webapp', '无签名普通参数保留（照页面自己发的形状翻页）');
  const page = D.dyPageUrl('https://www.douyin.com', tpl.apiPath, tpl.params, 'cursor', 40);
  assert.ok(page.includes('cursor=40'), '翻页游标可换');
  assert.strictEqual(D.dyExtractSecUid('https://www.douyin.com/user/MS4wLjABAAAAAche8'), 'MS4wLjABAAAAAche8');
  assert.ok(!/[\\/:*?"<>|]/.test(D.dySafeName('a/b:c*d?')), '文件名安全化去掉非法字符');

  // ② 后端端点：/dycrawl NDJSON 流式、校验入参
  assert.ok(/r\.post\('\/dycrawl'/.test(routes), '必须有 /dycrawl 端点');
  assert.ok(routes.includes('application/x-ndjson'), 'dycrawl 走 NDJSON 流式播报（进度实时可见）');
  assert.ok(routes.includes('runDyCrawl'), '端点接 runDyCrawl 确定性抓取器');
  // ③ 抓包摸清接口（不是写死）：先旁听页面自己发的请求提炼模板、签名参数丢弃
  const dycrawlSrc = fs.readFileSync(new URL('../src/browser/dycrawl.ts', import.meta.url), 'utf8');
  assert.ok(dycrawlSrc.includes('netCaptureStart'), '必须先「抓包自现」旁听摸清接口（接口随账号/版本漂移也不怕·用户的「先把接口拿到」）');
  assert.ok(dycrawlSrc.includes('评论-md'), '逐视频落 markdown 到「评论-md」目录（像批量整理知识库）');
  assert.ok(dycrawlSrc.includes('DY_MAPS'), '大 JSON 必须在页内先瘦身（真机实证 aweme/post 单页 ≈600KB 撞 evalJs 200KB 上限被截成无法解析）');
  assert.ok(dycrawlSrc.includes('全部评论汇总.md'), '最后把所有视频评论汇总成一份');
  assert.ok(dycrawlSrc.includes('fs.existsSync(file)'), '断点续抓：已落过的视频跳过（重复跑绝不重复抓）');
  // ④ 引擎工具：注册 + NDJSON 读取 + 汇总转 Word + 下载卡片 + 提示词路由
  assert.ok(/"video_comments":\s*\{/.test(tools), 'video_comments 工具必须在册');
  assert.ok(/def tool_video_comments\(/.test(tools), 'tool_video_comments 必须实现');
  assert.ok(tools.includes('markdown_to_docx(title, md_text, plain=True)'), '汇总 md 转 Word 按纯文本落段（评论里的 Markdown 符号不走形）');
  assert.ok(tools.includes('一律改用 `video_comments` 工具'), 'browser 工具说明必须把「抖音博主全量评论」路由到新工具（别再走旧的逐屏循环）');
});

test('快手评论确定性抓取器：摸 GraphQL 接口（请求体带 pcursor）→深搜取列表→按 id 去重→逐视频落 md（用户 2026-07-21 抖音+快手）', async () => {
  const K = await import('../src/browser/kscrawl.js') as any;
  const routes = fs.readFileSync(new URL('../src/browser/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const mgr = fs.readFileSync(new URL('../src/browser/manager.ts', import.meta.url), 'utf8');

  // ① 抓包带请求体（GraphQL 站的接口形状全在请求体里）
  assert.ok(mgr.includes('requestBody'), '抓包自现必须顺带记请求体（快手 GraphQL 的 operationName/变量/游标都在里面）');
  // ② 纯函数真跑
  assert.strictEqual(K.ksExtractUserId('https://www.kuaishou.com/profile/3xabc123'), '3xabc123');
  const resp = { data: { visionComment: { comments: [{ commentId: 'k1', content: '好', authorName: '阿明', likedCount: 2, timestamp: 1753000000000, subCommentCount: 1, subComments: [{ commentId: 'k1r', content: '顶', authorName: '路人' }] }], pcursor: '9', noMore: false } } };
  const list = K.ksFindListDeep(resp, ['commentId']);
  assert.strictEqual(list.length, 1, '深搜要穿透包裹层找到评论数组（路径漂移也不怕）');
  assert.strictEqual(K.ksFindKeyDeep(resp, 'pcursor'), '9');
  const c = K.ksNormalizeComment(list[0]);
  assert.strictEqual(c.cid, 'k1');
  assert.strictEqual(c.nickname, '阿明');
  assert.strictEqual(c.replyTotal, 1);
  assert.strictEqual(c.replies[0].cid, 'k1r', '内嵌二级评论一并归一');
  assert.ok(c.time.startsWith('2025'), '毫秒时间戳换算成秒');
  const v = K.ksNormalizeVideo({ photoId: 'p1', caption: '第一条/作品' });
  assert.strictEqual(v.awemeId, 'p1');
  const tpl = K.ksTemplatesFromCaptured([{ url: 'https://www.kuaishou.com/graphql', requestBody: JSON.stringify({ operationName: 'commentListQuery', variables: { photoId: 'p1', pcursor: '' } }) }]);
  assert.ok(tpl && tpl.url.includes('graphql'), '必须从抓包请求体摸出 GraphQL 模板');
  assert.deepEqual(tpl.cursorPath, ['variables', 'pcursor']);
  const nextBody = K.ksSetKeyPath(tpl.body, tpl.cursorPath, '42');
  assert.strictEqual((nextBody as any).variables.pcursor, '42', '翻页＝克隆模板只换游标');
  assert.strictEqual((tpl.body as any).variables.pcursor, '', '原模板不被改（纯函数）');
  // ③ 路由按平台自动分流
  assert.ok(routes.includes('kuaishou') && routes.includes('gifshow'), '端点必须按链接平台自动分流快手');
  assert.ok(routes.includes('runKsCrawl'), '快手走 runKsCrawl');
  const ksSrc = fs.readFileSync(new URL('../src/browser/kscrawl.ts', import.meta.url), 'utf8');
  assert.ok(ksSrc.includes('评论-md') && ksSrc.includes('全部评论汇总.md'), '快手同样逐视频落 md 再汇总（与抖音同一份产物）');
  // ④ 二级回复全量展开（用户「漏抓取」根治）：模板按 commentId/rootCommentId 分类、确定性触发「展开回复」、逐条按游标翻完
  assert.strictEqual(K.ksClassifyBody({ variables: { photoId: 'p1', commentId: 'c1', pcursor: '' } }), 'subComment', '带 commentId 的变量＝二级回复接口');
  assert.strictEqual(K.ksClassifyBody({ variables: { photoId: 'p1', pcursor: '' } }), 'topComment', '只带 photoId＝顶层接口');
  const subTpl = K.ksTemplateByKind([
    { url: 'https://www.kuaishou.com/graphql', requestBody: JSON.stringify({ variables: { photoId: 'p1', pcursor: '' } }) },
    { url: 'https://www.kuaishou.com/graphql', requestBody: JSON.stringify({ variables: { photoId: 'p1', rootCommentId: 'c1', pcursor: '' } }) },
  ], 'subComment');
  assert.ok(subTpl && JSON.stringify(subTpl.body).includes('rootCommentId'), '必须按分类挑出二级回复模板（rootCommentId 也认）');
  assert.ok(ksSrc.includes('展开.*回复') && ksSrc.includes('subTpl'), '必须先确定性点「展开回复」摸清二级接口（冷门二级回复也全量展开）');
  assert.ok(ksSrc.includes('c.replyTotal <= c.replies.length'), '只对「回复数 > 内嵌已收数」的一级评论补抓（内嵌已全的不重复抓）');
  // ⑤ 两段式（用户 2026-07-21）：缺省只抓一级（纯接口·快而稳）出结果给用户确认；replies=true 才读状态补二级（绝不重抓一级）
  const dySrc2 = fs.readFileSync(new URL('../src/browser/dycrawl.ts', import.meta.url), 'utf8');
  assert.ok(dySrc2.includes('includeReplies') && dySrc2.includes('repliesDone'), '抖音必须两段式：一级状态落 json、repliesDone 已抓过的绝不重复抓');
  assert.ok(ksSrc.includes('discoverSubTpl') && ksSrc.includes('includeReplies'), '快手必须两段式：点「展开回复」摸二级接口只在补二级阶段做');
  assert.ok(routes.includes('includeReplies'), '端点必须透传 includeReplies');
  const tools2 = readEngineToolsSrc();
  assert.ok(tools2.includes('要不要接着抓二级评论'), '引擎工具一级出结果后必须让模型去问用户要不要抓二级（用户明令）');
  assert.ok(tools2.includes('"replies"'), '引擎工具必须有 replies 参数（补二级入口）');
  // ⑥ 打磨（2026-07-21 继续优化）：时间北京时间（不拿 UTC 差 8 小时糊弄）/限流退避值守重试/失败视频收尾补抓一轮
  const D = await import('../src/browser/dycrawl.js') as any;
  assert.strictEqual(D.dyFmtTime(1753000000), '2025-07-20 16:26', '评论时间必须按北京时间（UTC+8·不随运行机器时区漂移）');
  assert.strictEqual(D.dyFmtTime(0), '', '无时间戳→空串');
  assert.ok(D.dyIsRateLimit('HTTP 429') && D.dyIsRateLimit('被风控拦下') && !D.dyIsRateLimit('接口回绝'), '限流型错误判定（值守重试依据）');
  assert.ok(dySrc2.includes('失败视频补抓一轮') && ksSrc.includes('失败视频补抓一轮'), '失败视频收尾必须补抓一轮（不轻易放弃·抖音快手同一条）');
  assert.ok(dySrc2.includes('errs >= 8') && ksSrc.includes('errs >= 8'), '限流退避值守重试（连错 8 页才停·不再 3 页就死·用户「限流要值守重试不停」·真机实证 HTML 挑战页窗口期约 1 分钟级）');
  const chatHome2 = readChatHomeSrc(); // 2026-08-23 chatfmt 合并读（toolStatus 等待文案已随迁）
  assert.ok(chatHome2.includes("video_comments') return '正在抓取视频评论"), '抓取视频评论必须有长任务等待文案（大博主要跑一阵·别让人以为卡死）');
  // ⑦ 漏抓对账（2026-07-21）：标称评论数 vs 实抓数对账进 md/汇总，差得多如实标「可能没抓全」（绝不闷声）
  const mdWarn = D.dyVideoMarkdown({ awemeId: 'v9', title: 't', commentCount: 100 }, [D.dyNormalizeComment({ cid: 'x', text: 'a', user: { nickname: 'n' } })]);
  assert.ok(mdWarn.includes('对账提醒') && mdWarn.includes('实抓 1 条'), '实抓远少于标称必须出对账提醒（漏抓看得见）');
  const mdOk = D.dyVideoMarkdown({ awemeId: 'v9', title: 't', commentCount: 1 }, [D.dyNormalizeComment({ cid: 'x', text: 'a', user: { nickname: 'n' } })]);
  assert.ok(mdOk.includes('对账：') && !mdOk.includes('对账提醒'), '基本相符只记对账不告警');
  assert.ok(dySrc2.includes('漏抓对账') && ksSrc.includes('漏抓对账'), '汇总头必须有漏抓对账一行（抖音快手同一处）');
  // ⑧ 「已用时」心跳认住抓取长任务（timedStatus 关键词·否则计时器不跳）
  const timed = await import('../../frontend/src/utils/timedStatus.js') as any;
  assert.ok(timed.isTimedStatus('正在抓取视频评论（翻页拿全部视频、逐个抓评论），大博主要跑一阵，请稍候…'), '抓取视频评论必须被 isTimedStatus 认作长阶段（否则已用时不跳·又是干等）');
  // ⑨ 进度实时上浮 + 三级评论（2026-07-21 继续优化）：NDJSON 进度经 _task_status 滚进对话状态；抖音三级照 reply/list 递归（有界到三级）
  assert.ok(tools2.includes('_task_status(last_stage)'), '抓取进度必须经 _task_status 实时滚进对话状态（大博主跑一阵·看得见它在动）');
  assert.ok(dySrc2.includes('collectRepliesViaExpand'), '抖音三级回复照「抓包+展开」补全（真机实证：直连 reply/list 挂起超时·见 ⑪）');
  const md3 = D.dyVideoMarkdown({ awemeId: 'v1', title: 't', commentCount: 0 }, [{ cid: 'a', nickname: '甲', text: '一', digg: 0, time: '', replyTotal: 1, replies: [{ cid: 'b', nickname: '乙', text: '二', digg: 0, time: '', replyTotal: 1, replies: [{ cid: 'c', nickname: '丙', text: '三', digg: 0, time: '', replyTotal: 0, replies: [] }] }] }]);
  assert.ok(md3.includes('**丙**'), 'md 必须渲染三级嵌套');
  assert.ok(md3.includes('二级/三级回复'), '计数含三级');
  // ⑩ 对账口径修正（2026-07-21 继续优化·自检查漏）：一阶段标称含回复绝不能误报⚠；二阶段总数按状态重算
  const mdP1 = D.dyVideoMarkdown({ awemeId: 'v1', title: 't', commentCount: 100 }, [D.dyNormalizeComment({ cid: 'x', text: 'a', user: { nickname: 'n' } })], true);
  assert.ok(mdP1.includes('待确认后补抓') && !mdP1.includes('对账提醒'), '一阶段（二级未抓）只记进度·绝不出⚠误报（标称含回复会冤枉一级）');
  assert.ok(dySrc2.includes('recounted') && ksSrc.includes('recounted'), '二阶段评论总数必须按落盘状态重算（绝不能只报「新增回复数」）');
  // ⑪ 抖音二级回复走「抓包+真实鼠标展开」（★2026-07-21 真机实证：reply/list 无签名直连挂起超时、JS .click() 抖音不响应、真实鼠标点才触发）
  assert.ok(dySrc2.includes('collectRepliesViaExpand'), '抖音二级必须走抓包+确定性展开（直连 reply/list 已实证挂起超时）');
  assert.ok(!dySrc2.includes('fetchRepliesDeep'), '已实证的死路（直连翻 reply/list）绝不留着（5g）');
  assert.ok(dySrc2.includes('clickText('), '展开必须真实鼠标点（JS .click() 抖音不响应·真机实证）');
  assert.ok(dySrc2.includes('dataset.owlc'), '点过的展开按钮打记号绝不重复点（否则三级永远轮不到）');
  assert.ok(dySrc2.includes('人机验证'), '必须探测抖音人机验证并如实提示用户去面板处理（绝不硬闯）');
  // ⑫ 防抓错人（用户 2026-07-21 真机坑「把自己账号下面的视频评论也抓进去了」）：uid 权威识别+交叉验证不对就中止
  assert.strictEqual(D.dyExtractSecUid('https://www.douyin.com/user/self'), '', '/user/self 的 self 绝不是 uid（保留段必须排除）');
  assert.ok(dySrc2.includes('主页没打开对'), '输入 uid 与落地 uid 不一致必须中止（链接失效被顶到别人/自己主页·绝不顺着错页面抓）');
  assert.ok(dySrc2.includes('og:url') && dySrc2.includes('sec_uid'), 'uid 只从权威处认（og:url canonical/路由数据·任意锚点链接绝不作数）');
  assert.ok(ksSrc.includes('tplUserId') && ksSrc.includes('主页没打开对'), '快手同款：优先用页面自发接口里的 userId、不一致即中止');
  // ⑬ 知识库无进展看门狗（用户 2026-07-21 真机坑「整理了十几个小时还没好」）：30 分钟零事件自动中止可续（防慢滴漏挂死）
  const kbExec = fs.readFileSync(new URL('../src/kbcompile/executor.ts', import.meta.url), 'utf8');
  assert.ok(kbExec.includes('watchdog') && kbExec.includes('30 * 60 * 1000'), 'kbcompile 必须有无进展看门狗（30 分钟零事件杀子进程·绝不无声挂十几小时）');
  assert.ok(kbExec.includes('lastEventAt = Date.now()'), '任何事件都刷新看门狗计时');
  assert.ok(kbExec.includes('autoRetries') && kbExec.includes('restartAfterHandoff(task, rt'), '看门狗卡死必须走同一个有界交接 helper 自动续做（最多 2 次才兜底）');
  assert.ok(kbExec.includes('MAX_AUTO_RESTARTS') && kbExec.includes('已停止自动重启'), '连重连预算耗尽才如实兜底（绝不假装做完）');
  // ⑭ materials（微信资料整理）同款看门狗（2026-07-22 自查补齐）：图片识别成百上千次模型调用，
  //    一次慢滴漏挂死同样能让整理无声挂十几小时——必须有与 kbcompile 同款的无进展看门狗。
  const matExec = fs.readFileSync(new URL('../src/materials/executor.ts', import.meta.url), 'utf8');
  assert.ok(matExec.includes('watchdog') && matExec.includes('30 * 60 * 1000'), 'materials 必须有无进展看门狗（与 kbcompile 同款）');
  assert.ok(matExec.includes('lastEventAt = Date.now()'), 'materials 任何事件都刷新看门狗计时');
  assert.ok(matExec.includes('autoRetries') && matExec.includes('restartAfterHandoff(task, rt'), 'materials 看门狗卡死必须先自动重连接着做（最多 2 次才兜底；真的重新拉起引擎由 unit/materials-restart.test.ts 真跑）');
  // ⑮ 对话窗口长任务无进展看门狗（用户 2026-08-08 真机坑「汇总知识要点挂死近一小时·0 CPU 死等代理·点继续又从头重跑 55 分钟」）：
  //    ChatJobManager.spawnEngine 先前只监听 child 'close'，引擎不退出就永远等。补齐与面板同款的无进展看门狗——
  //    引擎任何一行输出刷新计时，连续 15 分钟零输出＝判卡死；可断点续做的知识库任务自动有界重开续做，其余如实报错兜底。
  const chatJobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.ok(chatJobsSrc.includes('ENGINE_NO_PROGRESS_MS') && chatJobsSrc.includes('startEngineNoProgressWatchdog('), '对话作业必须使用共享的无进展看门狗');
  assert.ok(chatJobsSrc.includes('onEngineNoProgress'), '看门狗触发必须走统一处置（自动续做 or 兜底报错）');
  assert.ok(chatJobsSrc.includes('watchdog.touch()'), '引擎任何一行输出都刷新看门狗计时（正常干活绝不误杀）');
  assert.ok(chatJobsSrc.includes('kbResumable') && chatJobsSrc.includes('MAX_AUTO_RESTARTS'), '可断点续做的知识库任务卡死→有界自动重开续做（超上限如实报错）');
  assert.ok(chatJobsSrc.includes('job.restarting') && chatJobsSrc.includes('job.child !== child'), '自动续做过渡窗/被顶替时旧子进程 close 只让位（不收尾/不误还名额）');
  assert.ok(chatJobsSrc.includes('"kb_resumable"'), '拦截引擎 kb_resumable 标记置位（纯服务端·不转发前端）');
  // ⑯ 对话版「整理成知识库」补齐断点续做（先前漏接·点继续从零重跑；根治重复整理同文件）：
  //    工具须传稳定 checkpoint_dir + raise_fatal_timeout（单次调用越墙钟硬超时→有界从断点续做），与面板 knowledge-base 同口径。
  const kbToolSrc = readEngineToolsSrc();
  assert.ok(kbToolSrc.includes('_kb_chat_checkpoint') && kbToolSrc.includes('checkpoint_dir=_ckpt_dir'), '对话版知识库工具必须传稳定断点目录（重跑/重开命中同一断点·只补没炼完的·绝不从头重炼）');
  assert.ok(kbToolSrc.includes('raise_fatal_timeout=True'), '对话版知识库补全必须开 raise_fatal_timeout（单次越墙钟硬超时→抛出交上层有界续做，绝不静默吞掉再死等）');
  assert.ok(kbToolSrc.includes('FatalModelTimeout') && kbToolSrc.includes('_KB_MAX_RESUMES'), '对话版知识库工具须接住超时、从断点有界重开续做（有上限防无限重开）');
  assert.ok(kbToolSrc.includes('kb_resumable'), '动模型前先发 kb_resumable 让后端看门狗认出可自动续做');
  // ⑰ _safe 绝不吞「须重启」致命异常（否则汇总阶段挂死被吞成空串→误判 ReductionCoverageError·丢重启信号）：
  const kbCoreSrc = fs.readFileSync(new URL('../../../engine/chatlog_organizer/knowledge_base.py', import.meta.url), 'utf8');
  assert.ok(kbCoreSrc.includes('if _is_fatal(exc):') && kbCoreSrc.includes('except BaseException as exc:  # noqa: BLE001 fatal'), '_safe 必须放行致命·须重启异常（fatal 原样上抛、其余照旧吞空串）');
  assert.ok(kbCoreSrc.includes('已压小过、到了互异知识点的自然下限'), '大语料归并到自然下限须接受未截断最小稿（绝不再把大语料判死为 ReductionCoverageError）');
});


// —— 剪辑器·一键自动字幕按**剪辑后**时间线配（用户 2026-07-22 真机坑「视频分割剪短了，字幕还是按剪短前自动配的」）——
//   纯函数 remapCuesToTimeline（frontend/utils/timeline.ts）：cue 起点落在哪个保留段就平移到那段时间线、被剪掉区间的 cue 丢弃；
//   keptSegmentsOfMaterial 按素材 URL 收集视频轨保留段。未剪辑时间线逐条恒等、零行为变化。
test('一键自动字幕·剪辑后时间线重映射（remapCuesToTimeline/keptSegmentsOfMaterial 真跑+编辑器接线）', async () => {
  const { createProject, remapCuesToTimeline, keptSegmentsOfMaterial } = await import('../../frontend/src/utils/timeline.js');

  // ① 未剪辑（保留段 == 原时间轴）→ 逐条恒等
  const identity = remapCuesToTimeline(
    [{ start: 1, end: 2.5, text: '你好' }],
    [{ timelineStart: 0, sourceIn: 0, duration: 10 }],
  );
  assert.deepEqual(identity, [{ start: 1, end: 2.5, text: '你好' }], '未剪辑必须逐条恒等');

  // ② 头部裁掉 5 秒（保留段 sourceIn=5、timelineStart=0）：源时间 6s 的句 → 时间线 1s
  const trimmed = remapCuesToTimeline(
    [{ start: 6, end: 7.5, text: '第二句' }, { start: 2, end: 3, text: '被裁掉的' }],
    [{ timelineStart: 0, sourceIn: 5, duration: 10 }],
  );
  assert.equal(trimmed.length, 1, '落在被裁掉区间的句必须丢弃');
  assert.deepEqual(trimmed[0], { start: 1, end: 2.5, text: '第二句' }, '头部裁剪后时间必须平移');

  // ③ 切掉中段（两段保留：源 0~10 → 线 0~10，源 20~30 → 线 10~20）：源 22s → 线 12s；被切走中段的句丢弃
  const mids = remapCuesToTimeline(
    [{ start: 22, end: 26, text: '后半' }, { start: 12, end: 14, text: '被切走的' }],
    [
      { timelineStart: 0, sourceIn: 0, duration: 10 },
      { timelineStart: 10, sourceIn: 20, duration: 10 },
    ],
  );
  assert.equal(mids.length, 1, '落进被切走中段的句必须丢弃');
  assert.equal(mids[0].start, 12, '中段拼接后时间必须按目标段平移');

  // ④ 句尾跨出保留段尾 → 截齐到段尾（不溢出到下一段被删掉的时间）
  const clamped = remapCuesToTimeline(
    [{ start: 8, end: 15, text: '跨界的句' }],
    [{ timelineStart: 0, sourceIn: 0, duration: 10 }],
  );
  assert.deepEqual(clamped, [{ start: 8, end: 10, text: '跨界的句' }], '句尾跨段必须截齐、绝不溢出');

  // ⑤ 空片段清单 → 原样返回（空时间线绝不误删字幕）
  const passthrough = remapCuesToTimeline([{ start: 1, end: 2, text: 'x' }], []);
  assert.equal(passthrough.length, 1, '没有可映射片段时必须原样返回、绝不误删');

  // ⑥ keptSegmentsOfMaterial：只收该 URL 的视频轨片段、字幕轨不算
  const proj: Project = {
    ...createProject(1280, 720),
    tracks: [
      { id: 'v1', kind: 'video', clips: [{ id: 'c1', materialId: 'm1', start: 0, duration: 5, inPoint: 5 }, { id: 'c2', materialId: 'm1', start: 5, duration: 5, inPoint: 20 }] },
      { id: 't1', kind: 'text', clips: [{ id: 's1', materialId: 'm1', start: 0, duration: 1, inPoint: 0 }] },
    ],
  };
  const mats: Material[] = [{ id: 'm1', name: 'a.mp4', kind: 'video', url: 'file:///a.mp4' }];
  const segs = keptSegmentsOfMaterial(proj, mats, 'file:///a.mp4');
  assert.equal(segs.length, 2, '同素材被剪成的两段都必须收进来');
  assert.deepEqual(segs[0], { timelineStart: 0, sourceIn: 5, duration: 5 });
  assert.deepEqual(segs[1], { timelineStart: 5, sourceIn: 20, duration: 5 });
  assert.equal(keptSegmentsOfMaterial(proj, mats, 'file:///other.mp4').length, 0, '别的素材一段都不能收');

  // ⑦ 编辑器接线钉死：自动字幕必须走「保留片段混音规格」切片识别（混出来就是剪辑后时间线·被删段不参与识别）
  const editorSrc = readStudioEditorSrc();
  assert.ok(editorSrc.includes('buildAutoSubMixSpec'), '一键自动字幕必须按保留片段规格切片识别（否则已删段的话还会被识别成字幕）');
  assert.ok(/保留下来的这些片段里没有找到声音/.test(editorSrc), '全部没声时必须如实告知、绝不静默出一轨空字幕');
});

// —— 一键自动字幕·保留片段混音规格（用户 2026-07-22 双坑同根「音频轨人声漏识别 / 已删段落字幕残留」）——
//   纯函数 buildAutoSubMixSpec（frontend/utils/timeline.ts）：把时间线上**保留的**视频/音频片段折成 {materialIds, spec}——
//   被剪掉的段落不参与识别、音频轨人声不漏、挂了「去掉声音」的跳过、混出来就是剪辑后时间线。
//   后端 /api/studio/auto-subtitle 校验透传 mixSpec → 引擎 _extract_wav_16k_mono_mix_spec 切片+定时混音。
test('一键自动字幕·保留片段混音规格全链（buildAutoSubMixSpec 真跑+后端透传+引擎切片混音）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // ① 纯核真跑：底轨 2 段（中间被剪掉一段不造段）＋摄像头轨 1 段＋音频轨 1 段＋挂去声 1 段＋字幕轨 1 段
  const r1 = T.addTrack(T.createProject(1440, 2560), 'video');
  const r2 = T.addTrack(r1.project, 'video');
  const r3 = T.addTrack(r2.project, 'audio');
  const r4 = T.addTrack(r3.project, 'text');
  let p = r4.project;
  p = T.addClip(p, r1.trackId, { id: 'b1', materialId: 'base', start: 0, duration: 5, inPoint: 10 });
  p = T.addClip(p, r1.trackId, { id: 'b2', materialId: 'base', start: 5, duration: 5, inPoint: 40 }); // 源 10~40 被剪掉→绝不参与
  p = T.addClip(p, r2.trackId, { id: 'c1', materialId: 'cam', start: 2, duration: 3, inPoint: 7 });
  p = T.addClip(p, r3.trackId, { id: 'a1', materialId: 'voice', start: 4, duration: 2, inPoint: 1 });
  p = T.addClip(p, r3.trackId, { id: 'a2', materialId: 'voice2', start: 6, duration: 2, inPoint: 0 });
  p = T.setClipEffect(p, 'a2', 'mute'); // 挂了去掉声音→跳过
  p = T.addClip(p, r4.trackId, { id: 's1', materialId: '', start: 0, duration: 1, inPoint: 0, text: '字幕' });
  const mats = [
    { id: 'base', kind: 'video', url: '/api/media/d/v/base.webm' },
    { id: 'cam', kind: 'video', url: '/api/media/d/v/cam.webm' },
    { id: 'voice', kind: 'audio', url: '/api/media/d/a/v.mp3' },
    { id: 'voice2', kind: 'audio', url: '/api/media/d/a/v2.mp3' },
  ];
  const { materialIds, spec } = T.buildAutoSubMixSpec(p, mats as never);
  assert.deepEqual(materialIds, ['base', 'cam', 'voice'], '素材登记不含去声段素材与字幕轨');
  assert.equal(spec.length, 4, '保留的视频+音频段都进规格（b1/b2/c1/a1·去声段与字幕轨不进）');
  assert.deepEqual(spec[0], { source: 0, s: 10, e: 15, t: 0 }, '底轨第 1 段按源内区间切片、落到时间线起点');
  assert.deepEqual(spec[1], { source: 1, s: 7, e: 10, t: 2 }, '摄像头段也进规格（音频轨人声不漏）');
  assert.deepEqual(spec[2], { source: 2, s: 1, e: 3, t: 4 }, '音频轨配音段也进规格（按出现时刻排序）');
  assert.deepEqual(spec[3], { source: 0, s: 40, e: 45, t: 5 }, '底轨第 2 段（源 40 起）——源 10~40 被剪掉的部分绝不出现');
  assert.ok(!spec.some((m) => m.s >= 10 && m.e <= 40 && m.source === 0 && m.s !== 10), '被剪掉的源区间绝不造段');
  // 单段模式：只收选中那一段
  const one = T.buildAutoSubMixSpec(p, mats as never, 'c1');
  assert.deepEqual(one.spec, [{ source: 0, s: 7, e: 10, t: 2 }], '单段模式只收选中段（右侧生成字幕按钮用）');
  // 解析不出地址的片段跳过不连累整批
  const { spec: spec2 } = T.buildAutoSubMixSpec(p, [] as never);
  assert.equal(spec2.length, 0, '素材地址解析不出→空规格（调用方如实拦）');
  // ② 全链接线钉死
  const editorSrc = readStudioEditorSrc();
  assert.ok(/mixSpec: specUp/.test(editorSrc), '一键自动字幕必须把规格交给 studioAutoSubtitle');
  assert.ok(/为这段生成字幕/.test(editorSrc) && /generateSubtitleForClip/.test(editorSrc), '右侧属性面板必须有「为这段生成字幕」按钮');
  assert.ok(/appendSubtitleCues/.test(editorSrc), '单段字幕必须**追加**进字幕轨（绝不整轨替换把已有字幕顶掉）');
  assert.ok(/hasSubtitleCuesInRange/.test(editorSrc), '已有字幕的段必须如实提示、绝不叠双份');
  const apiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8');
  assert.ok(apiSrc.includes('header.mixSpec'), 'api 必须把 mixSpec 放进请求头');
  const routesSrc = readStudioRoutesSrc();
  assert.ok(routesSrc.includes('mixSpec'), '后端必须校验透传 mixSpec 给引擎');
  const cutSrc = readScreencutSrc();
  assert.ok(/def _extract_wav_16k_mono_mix_spec/.test(cutSrc), '引擎必须有按规格切片定时混音');
  assert.ok(/atrim=start=/.test(cutSrc) && /adelay=/.test(cutSrc) && /amix=inputs=/.test(cutSrc), '引擎必须切片→定时→混音');
  const cliSrc = readCliSrc();
  assert.ok(cliSrc.includes('mixSpec'), '引擎 cli 必须接 mixSpec');
});

// —— 剪辑器·一键批量配音（用户 2026-07-22「在一键自动字幕下面增加一个一键配音按钮，为所有字幕批量配音」）——
//   字幕面板新按钮：逐句 studioTts 合成→各自对齐那句字幕出现的时刻 placeClipOnFreeTrack 落音频轨；
//   已配音句跳过（断点续配不叠双份）·单句失败不连累整批·配音片段一次性落当前工程（单步撤销·不覆盖用户中途改动）。
test('一键批量配音·按钮与逐句合成落轨接线（voiceoverAllCues）', async () => {
  const ed = readStudioEditorSrc();
  assert.ok(/为所有字幕批量配音/.test(ed), '字幕面板必须有「为所有字幕批量配音」按钮');
  assert.ok(/async function voiceoverAllCues/.test(ed), '必须有 voiceoverAllCues 批量配音函数');
  assert.ok(/voiceoverAllCues[\s\S]{0,3000}studioTts\(/.test(ed), '批量配音必须逐句调 studioTts（复用配置的语音合成大模型）');
  assert.ok(/dubbedAt/.test(ed) && /配音·/.test(ed), '必须跳过已有「配音·」片段的句（断点续配·绝不叠双份出声）');
  assert.ok(/noModel/.test(ed) && /aborted = true/.test(ed), '没配语音合成大模型必须立即如实拦（不逐句白跑）');
  assert.ok(/placeClipOnFreeTrack\(p, 'audio'/.test(ed), '配音片段必须落音频轨（冲突自动另起轨·与单句配音同一条路）');
  assert.ok(/start: c\.start/.test(ed), '每句配音必须对齐那句字幕出现的时刻');
  assert.ok(/commit\(p\)/.test(ed), '配音片段必须一次性落定（单步 commit＝一步撤销·不覆盖用户中途改动）');
  assert.ok(/失败 \{1\} 句[^']*', \[placements\.length, failed\]/.test(ed), '单句失败必须如实报失败句数（绝不假装全成）');
  // 防重复点：批量进行中按钮禁用
  assert.ok(/ttsBatchBusy \|\| !!ttsBusy/.test(ed), '合成中按钮必须禁用（防重复点出重复任务）');
});

// —— 剪辑器·画中画小窗级美化衬底（用户 2026-07-22「选中画中画点美化衬底不生效」）——
//   病根：美化衬底片段效果此前只对底轨段烧，画中画叠加层挂了就「亮着却不生效」（预览/导出都不理）。
//   修：叠加层效果透出 beautify（前端导出计划＋后端 parseOverlays 白名单）→ 引擎 build_overlay_chain 在装框后裱衬底（_beautify_chain 字面量/_BEAUTIFY_EXPR_F 表达式）；
//   预览：小窗媒体垫衬底深色 + 内容缩进 0.88（与引擎同口径）。
test('画中画小窗级美化衬底·效果透出与引擎裱衬底（parseOverlays＋build_overlay_chain＋预览）', async () => {
  const { parseOverlays } = await import('../src/studio/routes.js');
  // ① 后端白名单：beautify 必须透出（与 mute 共存），其余效果仍丢
  const ovs = parseOverlays([{ source: 0, s: 0, e: 2, t: 0, x: 0.6, y: 0.05, w: 0.3, h: 0.3, effects: ['mute', 'beautify', 'speed'] }], 1);
  assert.equal(ovs.length, 1);
  assert.deepStrictEqual(ovs[0].effects, ['mute', 'beautify'], 'mute+beautify 都必须透出（speed 不是叠加层效果·仍丢）');
  // ② 前端导出计划：叠加片段挂美化衬底必须进 effects
  const tl = fs.readFileSync(new URL('../../frontend/src/utils/timeline.ts', import.meta.url), 'utf8');
  assert.ok(/hasClipEffect\(c, 'beautify'\)\) ovEffs\.push\('beautify'\)/.test(tl), '导出计划必须把画中画 beautify 写进叠加层 effects');
  // ③ 引擎链：装框后裱衬底（字面量链/表达式链都在·与整片同一衬底色）
  const cut = readScreencutSrc();
  assert.ok(/has_beautify[\s\S]{0,200}_beautify_chain/.test(cut), '引擎 build_overlay_chain 必须接画中画级美化衬底');
  assert.ok(/_BEAUTIFY_EXPR_F/.test(cut), '显式裁剪层必须有表达式版衬底链兜底');
  // ④ 预览接线：小窗垫衬底深色 + 内容缩进 0.88
  const ed = readStudioEditorSrc();
  assert.ok(/beautify: hasClipEffect\(f\.clip, 'beautify'\)/.test(ed), 'activeOverlays 必须带 beautify 标记');
  assert.ok(ed.includes("'#1E1B2E'") && /scale\(0\.88\)/.test(ed), '预览小窗必须垫衬底深色并缩进 0.88（与引擎同口径）');
});


// —— 画中画效果一致性（用户 2026-07-23「导出与预览不一致」补齐）：锐化/淡入淡出/变速在画中画上预览+导出都真生效；
//   定格结尾/来回循环只限底轨（画中画挂这两类导出不接·按钮如实置灰不亮假按钮）；去黑边预览同步裁。
test('画中画效果一致性（锐化/淡入淡出/变速真生效＋定格循环限底轨＋去黑边预览）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // ① 导出计划：叠加层变速必须展宽素材区间并带 rate；锐化/淡入淡出必须进 effects
  const r1 = T.addTrack(T.createProject(1440, 2560), 'video');
  const r2 = T.addTrack(r1.project, 'video');
  let p = T.addClip(r2.project, r1.trackId, { id: 'b', materialId: 'mv', start: 0, duration: 10, inPoint: 0 });
  p = T.addClip(p, r2.trackId, { id: 'o', materialId: 'cam', start: 0, duration: 3, inPoint: 0 });
  p = T.setClipEffect(p, 'o', 'speed', { rate: 2 });
  p = T.setClipEffect(p, 'o', 'sharpen');
  p = T.setClipEffect(p, 'o', 'fade');
  const plan = T.timelineExportPlanComposite(p);
  const ov = plan.overlays[0];
  assert.equal(ov.e, 6, '变速 2×：素材区间必须展宽到 6（3 秒×2）');
  assert.equal(ov.rate, 2, '变速必须带 rate 给引擎');
  assert.deepEqual(ov.effects, ['sharpen', 'fade'], '锐化/淡入淡出必须进叠加层 effects');
  // 预览取帧：变速段按倍率推进
  const frames = T.overlayFramesAt(p, 1.5);
  assert.ok(Math.abs(frames[0].sourceTime - 3) < 1e-6, '预览取帧必须按倍率推进（1.5s×2＝源 3s）');
  // ② 后端白名单/透传
  const { parseOverlays, parseAudios } = await import('../src/studio/routes.js');
  const ovs = parseOverlays([{ source: 0, s: 0, e: 6, t: 0, x: 0.5, y: 0, w: 0.3, h: 0.3, effects: ['sharpen', 'fade', 'speed'], rate: 2 }], 1);
  assert.deepEqual(ovs[0].effects, ['sharpen', 'fade'], '后端白名单必须放行 sharpen/fade（speed 是 rate 不是效果名）');
  assert.equal(ovs[0].rate, 2, '后端必须透传 rate');
  const aus = parseAudios([{ source: 0, s: 0, e: 6, t: 0, rate: 0.5 }], 1);
  assert.equal(aus[0].rate, 0.5, '纯音频轨 rate 也必须透传');
  // ③ 预览接线钉死
  const aus2 = parseAudios([{ source: 0, s: 0, e: 6, t: 0, fade: true }], 1);
  assert.equal(aus2[0].fade, true, '纯音频轨 fade 也必须透传（引擎 afade·声音随画面一起淡）');
  const ed = readStudioEditorSrc();
  assert.ok(/previewPlaybackRate\.value \* \(ov\.rate \|\| 1\)/.test(ed), '画中画预览播放速率必须乘本段变速');
  assert.ok(/previewPlaybackRate\.value \* \(au\.rate \|\| 1\)/.test(ed), '音频轨预览播放速率必须乘本段变速');
  assert.ok(/url\(#se-sharpen\)/.test(ed) && /o\.sharpen/.test(ed), '画中画锐化预览必须挂卷积滤镜');
  assert.ok(/fadeOp/.test(ed), '画中画淡入淡出预览必须有透明度系数');
  // ④ 定格/循环限底轨（画中画挂这两类导出不接·按钮如实置灰不亮假按钮）
  assert.ok(/const canTimeFx = computed/.test(ed) && /isBaseVideoClip/.test(ed.match(/const canTimeFx[\s\S]{0,300}/)?.[0] || ''), '时间类效果必须只限底轨（canTimeFx）');
  assert.ok(/:disabled="!canTimeFx"/.test(ed), '定格结尾按钮必须用 canTimeFx 置灰');
  // ⑤ 去黑边预览：检测+变换接线
  assert.ok(/detectBlackBars/.test(ed) && /deblackCrop/.test(ed), '去黑边预览必须有黑边检测与裁后放大');
  assert.ok(/el\.volume = Math\.max\(0, Math\.min\(1, ov\.fadeOp/.test(ed), '画中画淡入淡出预览音量必须随画面一起淡');
  assert.ok(/el\.volume = Math\.max\(0, Math\.min\(1, aFade\)\)/.test(ed), '音频轨淡入淡出预览音量必须同步淡');
  assert.ok(/watch\(previewFadeOpacity/.test(ed), '底轨淡入淡出预览音量必须随黑遮罩一起淡');
});

// —— 编程可用的多模态武器库（用户 2026-07-31 明令）——
// 让编程功能知道系统配了哪些多模态大模型、做游戏/UI/网页项目时主动调用配齐素材（UI/图标/背景/人物道具/音效/3D/视频效果）。
test('编程武器库·多模态清单（引擎 media_capabilities_block + agent 注入 build_system_prompt）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def media_capabilities_block/.test(tools), '必须有武器库清单函数');
  for (const g of ['_IMAGE_GEN', '_VIDEO_GEN', '_THREED_GEN', '_SPEECH_GEN', '_MUSIC_GEN']) {
    assert.ok(tools.includes(g), `清单必须覆盖 ${g}`);
  }
  assert.ok(/没配/.test(tools) || /caps\.append/.test(tools), '只列真配置的（没配不列）');
  assert.ok(/save_to 填项目文件夹的绝对路径/.test(tools), '必须要求素材用 save_to 填项目绝对路径落进项目文件夹');
  assert.ok(/绝不引用不存在的文件/.test(tools), '必须钉死「绝不引用不存在的素材文件」');
  const promptPy = fs.readFileSync(new URL('../../../engine/owlagent_engine/prompt.py', import.meta.url), 'utf8');
  assert.ok(/media_block=None/.test(promptPy) && /stable\.append\(media_block\.strip\(\)\)/.test(promptPy),
    'build_system_prompt 必须接 media_block 参数并注入');
  const agentPy = readAgentSrc();
  assert.match(agentPy, /_media\s*=\s*media_capabilities_block\(\) if ['"]coding['"] in _selected_rule_packs else None/,
    '仅编程规则启用时构建多模态清单，避免普通对话额外加载');
  assert.match(agentPy, /build_system_prompt_parts\([\s\S]*?\bmedia_block\s*=\s*_media\b/,
    '必须把本轮选中的多模态清单传给系统提示构建函数');
});

// —— 编程工作台八轮（用户 2026-08-01 明令）：素材自动落项目 assets + old 空白容错 ——
test('八轮①素材自动落项目 assets（_auto_save_assets_to_project + 四路媒体都接）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _auto_save_assets_to_project/.test(tools), '必须有素材自动落盘函数');
  assert.ok(/def _project_root/.test(tools), '必须有项目根推导');
  assert.ok(/assets\//.test(tools) && /record_changed_file\(fp\[:300\], "write"\)/.test(tools) && /_FILES_CHANGED_TURN\.append\(item\)/.test(tools), '必须落 assets 并记进改动清单');
  const hooks = tools.match(/_auto_save_assets_to_project\(/g) || [];
  assert.ok(hooks.length >= 4, 'image/video/music/speech 四路都要接（改 A 漏 B 防回归）');
});

// —— 编程工作台十五轮（用户 2026-08-01 继续优化）：改动时间线 + 复制交付说明 ——
test('十五轮①改动时间线（filesChanged 带 at + 总览按时间排）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/"at": _tf\.time\(\)|"at": _tf2\.time\(\)/.test(tools), '事件必须带时间戳');
  const ch = readChatHomeSrc();
  assert.ok(/sort\(\(a, b\) => \(a\.at \|\| 0\) - \(b\.at \|\| 0\)\)/.test(ch), '总览必须按时间排');
  assert.ok(/timeText/.test(ch) && /ov-time/.test(ch), '必须显示改动时刻');
});

// —— 编程工作台十八轮（用户 2026-08-01 明令「增加自动抠图功能」+「原型机被当背景图接入」）——
test('十八轮①立绘自动抠图（纯色底抠透明、驳杂背景不抠）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _maybe_cutout_sprite/.test(tools), '必须有抠图函数');
  assert.ok(/did_cut/.test(tools), '落盘必须接抠图');
  assert.ok(/far > len\(edge\) \* 0\.15/.test(tools), '驳杂背景必须不抠（防把好背景挖成筛子）');
});

// —— 编程工作台十九轮（用户 2026-08-02 继续优化）：右键抠图入口 + 容差可调 + 纯色底引导 ——
test('十九轮①图片右键「抠图」入口（menu 两项+发送抠图）', () => {
  const ch = readChatHomeSrc();
  assert.ok(/imgMenuCutout/.test(ch) && /openImgMenu/.test(ch), '必须有右键菜单与抠图动作');
  assert.ok(/@click="imgMenuCutout"><LineIcon name="scissors" \/>抠图（透明背景）<\/button>/.test(ch), '菜单必须有抠图项，点了走 imgMenuCutout');
  assert.ok(/@click="imgMenuCanvas"><LineIcon name="edit" \/>画布标注改图<\/button>/.test(ch), '画布改图入口必须仍在，点了走 imgMenuCanvas（零回归）');
});

test('十九轮②抠图容差可调（tight 参数进工具与说明书）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _maybe_cutout_sprite\(b64, kind, force=False, tight=0\)/.test(tools), '必须有 tight 参数');
  assert.ok(/"tight": \{"type": "integer"/.test(tools), '说明书必须带 tight');
});

// —— 抠图源图三重兜底（用户 2026-08-02 真机「右键抠图提示找不到图片」）——
test('抠图源图三重兜底：前端带图发送+后端抠图意图带最近图+引擎翻消息兜底', () => {
  const ch = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8');
  assert.ok(/attachments\.value = \[\{ name: '待抠图\.png'/.test(ch), '前端右键抠图必须把图随消息发出');
  const routes = fs.readFileSync(new URL('../../backend/src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(/wantsCutout/.test(routes) && /抠图\|抠出来\|去背景/.test(routes), '后端必须把抠图意图纳入带图逻辑');
  const cli = readEngineCliSrc();
  assert.ok(/if not req\.get\("sourceImage"\)/.test(cli), '引擎必须从消息里翻最近一张图兜底');
});

// —— 抠图指定第几张（用户 2026-08-02「有可能指定前面几轮对话的图」）——
test('抠图支持指定第几张（_CONV_IMAGES 全清单 + index 参数）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/_CONV_IMAGES/.test(tools) && /set_conv_images/.test(tools), '必须有会话全图清单');
  assert.ok(/"index": \{"type": "integer"/.test(tools), '说明书必须带 index');
  const cli = readEngineCliSrc();
  assert.ok(/_all_imgs/.test(cli) && /set_conv_images\(_all_imgs\)/.test(cli), 'cli 必须收集全图清单');
});

// —— 编程工作台二十一轮（用户 2026-08-02 继续优化）：清单分组 + 验收截图 + 继续完善 ——
test('二十一轮①素材清单按类型分组（立绘/背景/音频分开列）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/立绘（当精灵图用）：/.test(tools) && /背景（整页铺用）：/.test(tools), '清单必须分组');
});

test('二十二轮③素材只认媒体扩展名 + 引擎端门禁钉死收口闸', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/_MEDIA_EXTS = /.test(tools), '素材必须只认媒体扩展名（说明 txt 不凑数）');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestClosingOrphanGate/.test(eng), '引擎端必须有收口闸测试类');
});

// —— 编程工作台三十二轮（用户 2026-08-03「assets 里的素材现在还没分类」）：分类落盘 ——
test('三十二轮①新素材自动存进分类子夹（立绘/背景/音频/视频/3D）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _asset_class_subdir/.test(tools), '必须有分类子夹判定');
  assert.ok(/assets\/\{sub\}\/\{kind\}-/.test(tools) || /f"assets\/\{sub\}/.test(tools), '落盘相对路径必须带分类子夹');
});

test('抽取音视频逐文件心跳（看门狗不再误杀慢文件·西西弗斯死循环根治）', () => {
  const w = fs.readFileSync(new URL('../../../engine/chatlog_organizer/wechat_materials.py', import.meta.url), 'utf8');
  assert.ok(/"media_start": fn\}/.test(w), '每个音视频文件处理前必须先发心跳');
  assert.ok(/正在处理音\/视频「/.test(w), '进度文案必须显示正在处理哪个文件');
});

// —— 格式强制纠正不再误压混合批量（用户 2026-08-03「我没让做PPT呀，怎么做了这么多PPT」）——
test('格式识别只认指令性说法 + 混合批量不强制（清单里参观接待PPT不再压全部）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def detect_user_format_hint/.test(tools), '必须有统一格式识别函数');
  assert.ok(/混合批量|多种格式/.test(tools), '混合批量必须不强制');
  const cli = readEngineCliSrc();
  assert.ok(/detect_user_format_hint\(_last_user\)/.test(cli), 'cli 必须走统一识别函数');
  assert.ok(!/re\.search\(r"ppt\|演示文稿\|幻灯片/.test(cli), '旧的全文搜 ppt 逻辑必须已删（它把 34 个表格全压成 pptx）');
});

// —— 表格类格式哨兵（用户 2026-08-03「我没让做PPT呀」后续·双保险）——
test('表格类标题给 pptx 回执带哨兵提醒 + 提示词明令表格类默认 xlsx', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/格式哨兵：《/.test(tools) && /这类该用 format=xlsx 出 Excel/.test(tools), 'make_document 必须有表格类格式哨兵');
  const pr = fs.readFileSync(new URL('../../../engine/owlagent_engine/prompt.py', import.meta.url), 'utf8');
  assert.ok(/表格类内容（登记表\/统计表\/清单\/看板/.test(pr) && /绝不做成 pptx/.test(pr), '提示词必须明令表格类默认 xlsx');
});

test('安全P0批：媒体预处理属主边界+处理完整才删源（BUG-30）；长任务先验权再动手（BUG-33）', () => {
  const mstore = fs.readFileSync(new URL('../src/media/store.ts', import.meta.url), 'utf8');
  assert.ok(mstore.includes('isOwnedPath'), '媒体库必须有属主边界判定');
  const mroutes = fs.readFileSync(new URL('../src/media/routes.ts', import.meta.url), 'utf8');
  assert.ok(/const access = mediaAccessFromAuth\(media, a\);[\s\S]*?const scoped = \{ \.\.\.access, publicMode: true, role: 'user' as const \};[\s\S]*?resolveMediaUrl\(media, String\(body\.url \|\| ''\), scoped\)/.test(mroutes), '预处理必须先按真实 AuthInfo 验属主再解析源');
  assert.ok(mroutes.includes('preprocessOk &&'), '没处理完绝不删源（处理完整才删）');
  // 2026-08-20 复证补强：降级路径（服务没起/没装包/转写全失败）preprocessMedia 正常返回 ok:false、不抛错——
  // 「没抛错就删源」等于失败仍删源。删源必须钉在「处理完整」(result.done) 上，且降级分支必须报 done:false。
  assert.ok(/preprocessOk = !!result\.done/.test(mroutes), '删源口径必须认 result.done（处理完整），不认「没抛错」');
  const mpre = fs.readFileSync(new URL('../src/media/media-preprocess.ts', import.meta.url), 'utf8');
  const noPkg = mpre.indexOf('没装本地多模态包');
  const noSvc = mpre.indexOf('本地语音服务没启动');
  assert.ok(noPkg > 0 && noSvc > 0, '两条降级说明必须还在');
  assert.ok(/没装本地多模态包[^;]+;\s*\n\s*done = false/.test(mpre), '没装包降级必须 done=false（留源待重试）');
  assert.ok(/本地语音服务没启动[^;]+;\s*\n\s*done = false/.test(mpre), '服务没启动降级必须 done=false（留源待重试）');
  for (const f of ['kbcompile', 'materials'] as const) {
    const src = fs.readFileSync(new URL(`../src/${f}/executor.ts`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const cIdx = src.indexOf('cancel(username');
    const blk = src.slice(cIdx, cIdx + 700);
    assert.ok(blk.includes('stopEngineTree(') && blk.indexOf('store.get(username, id)') < blk.indexOf('stopEngineTree('), `${f}.cancel 必须先验属主再杀进程`);
  }
});
test('P2批：日志视区保底（BUG-10）+ ASR 文案与行为一致（BUG-08）', () => {
  const logs = fs.readFileSync(new URL('../../frontend/src/components/LogsPanel.vue', import.meta.url), 'utf8');
  assert.ok(/\.viewer \{[\s\S]{0,120}min-height: 240px/.test(logs), '日志正文视区必须有下限（绝不被日期页签挤没）');
  // 2026-09-20：一排日期按钮（原「换行 + 自己纵向滚、封顶 92px」）换成**系统原生的日期选择器**
  //   （用户：「可以选择任何日期，点选年月日，就像电脑系统的日期选择一样」）。意思一个字没变——
  //   日期区绝不抢正文视区——而且更稳：无论多少天日志，这一行都只有固定几个控件、且不换行。
  //   判据合成一条（两个条件同时成立才算过，标准只紧不松）。
  assert.ok(
    /\.files \{[\s\S]{0,300}flex-wrap: nowrap/.test(logs) && /type="date"/.test(logs),
    '日期区必须是不换行的一行 + 系统原生日期选择器（绝不换行去挤正文，也绝不退回一天一颗按钮）',
  );
  const mm = fs.readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8');
  assert.ok(!mm.includes('识别不通会自动退回本机'), 'ASR 文案不许承诺自动退本机（代码按 07-08 明令一路走云端如实报错）');
  // 源码注释也不许说谎（2026-08-20 复证补齐）：麦克风 /asr 路由与 runEngineAsr 的注释必须与「配云端绝不回落本机」的实现一致。
  const cr = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const asrBlk = cr.slice(cr.indexOf("r.post('/asr'"), cr.indexOf("r.post('/asr/prewarm'"));
  assert.ok(!/自动退回本机免费识别/.test(asrBlk), '麦克风 /asr 注释不许再承诺「自动退回本机」（实现是一路走云端如实报错）');
  const er = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.ok(!/据此\*\*自动退回本机免费识别/.test(er), 'runEngineAsr 注释不许再说后端据此自动退回本机（麦克风路径是如实上浮）');
});

test('第二轮同款·全链接线：反馈路由+记住并改进+查看器样式单源+字数+断连提示+任务工作台', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const routes = rd('../src/channels/routes.ts');
  assert.ok(routes.includes('/:id/messages/:msgId/feedback'), '反馈端点必须在（随消息持久化）');
  assert.ok(/rating !== 'up' && rating !== 'down' && rating !== ''/.test(routes), 'rating 白名单（up/down/空串撤销）');
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/setChannelMessageFeedback/.test(crv) && /feedbackReasonId/.test(crv), '前端反馈：原因输入+真调持久化接口');
  assert.ok(/rememberFromFeedback/.test(crv) && /addMemory\('preference'/.test(crv), '「记住并改进」走同一偏好接口（每轮注入·AI 下次自动照改）');
  // 图片查看器：复用同一 composable + 灯箱/缩略图墙样式单源（共享文件·不许组件私藏副本）
  assert.ok(/useImageViewer\(convImages, showToast\)/.test(crv), '复用主对话同一台 useImageViewer（翻页/缩略图墙/批量下载）');
  assert.ok(/class="lightbox"/.test(crv) && /class="gallery"/.test(crv), '通道窗口用主窗口真身灯箱+缩略图墙');
  assert.ok(!/\.cr-lightbox\s*\{/.test(crv), '不许私藏 cr-lightbox 样式副本（样式单源·只准住共享文件）');
  const shared = rd('../../frontend/src/styles/chat-messages.css');
  assert.ok(/\.lightbox\s*\{/.test(shared) && /\.gallery-panel\s*\{/.test(shared), '共享文件持有灯箱+缩略图墙样式（两视图同源真身）');
  const home = rd('../../frontend/src/views/ChatHome.vue');
  assert.ok(!/\.lightbox-dim\s*\{/.test(home), 'ChatHome 不再私藏灯箱样式（已迁共享文件·单源）');
  // 字数提示 + 断连提示 + 任务工作台（2026-08-29 拆出 ChannelWorkbench 子组件·UI/展开态自包含·数据聚合留父视图）
  assert.ok(/readableLen\(m\.text\) >= 400/.test(crv), '较长回复给字数参考（≥400 字·去排版记号·与主对话同款）');
  // 2026-08-30 用户：断连提示条已删（毫秒级轮询无缝兜底·提示纯噪声）——钉「不再有提示条+兜底机制还在」
  assert.ok(!/实时连接中断——/.test(crv), '断连提示条已删（用户明令·别加回来）');
  assert.match(crv, /onSettled:\s*\(old\)\s*=>\s*{\s*(?:\/\/[^\n]*\s*)*if \(sseAbort !== old\) return;\s*sseAbort = null;/,
    'SSE 只清理自己的连接，迟到收尾不得顶掉新连接');
  assert.match(crv, /if \(sseAbort && !sseAbort\.signal\.aborted\) return;/,
    '同一代次已有连接时不重新订阅');
  assert.match(crv, /if \(progress\.status === 'ok' && !receivingProgress\(\)\)/,
    '轮询期间恢复收包后，迟到的进度不得覆盖实时状态');
  assert.ok(/pr\.active && pr\.generating && !sseAbort/.test(crv), 'SSE 断开后快速轮询必须接管并按当前代次重连');
  const wb = rd('../../frontend/src/components/ChannelWorkbench.vue');
  assert.ok(/cr-wb-fab/.test(wb) && /任务工作台/.test(wb), '任务工作台子组件：右侧入口+面板（阶段/工具/技能/文件聚合）');
  assert.ok(/wbTasks/.test(crv) && /<ChannelWorkbench/.test(crv), '父视图聚合 wbTasks 并挂子组件（props 进·事件出）');
  assert.ok(/v-if="running \|\| tasks\.length"[^>]*class="cr-wb-fab"/.test(wb) && /:tasks="wbTasks"/.test(crv), '有任务痕迹才出现入口（不打扰纯聊天的通道）：入口按钮只在有进行中任务或有任务记录时出现');
});

// ============================================================================
// 第六轮同款收口（2026-08-29）：音视频附件——外部通道接入主对话同一台转写机器（preprocessMedia）。
// ============================================================================
test('第六轮同款·全链接线：音视频转写接主对话同一台+断点续传+删源口径+取消联动+前端携带', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① 同一台转写机器（与 chat/media-prep.ts preprocessMediaRefs 不另写一份）：断点 done.txt 秒回 + 按段缓存 + 转完删源 + 失败保留
  assert.ok(/preprocessMedia, buildMediaText, mimeFromUrl/.test(gwReply), '复用 media-preprocess 同一台（断点/删源/失败给话口径一致）');
  assert.ok(/transcriptCacheDir\(storageKey, media\.mediaKeyFromUrl\(url\)\)/.test(gwReply), '断点缓存按工作区+媒体键（与主对话同款）');
  assert.ok(/done\.txt/.test(gwReply), '整篇转完过 → done.txt 秒回（重试绝不重转）');
  assert.ok(/fs\.unlinkSync\(diskPath\)/.test(gwReply) && /fullyDone && \(mime\.startsWith\('video\/'\)/.test(gwReply.replace(/\r\n/g, '\n')), '只在整篇转完时删源（取消/中断保留续跑）');
  // ② 进度喂直播表 + 停止联动
  assert.ok(/feeder\?\.status\(`正在转写「\$\{name\}」…`\)/.test(gwReply), '转写进度喂直播表（网页实时见「正在转写…」）');
  assert.ok(/\(\) => feeder\?\.aborted\(\) === true/.test(gwReply), '停止生成 → 转写循环及时收手（不白烧）');
  assert.ok(/await transcribeMediaRefs\(s, workspaceKey, messages, feeder, mediaAccess, selectedMedia\)/.test(gwReply), 'core impl 在附件挂当轮后即转写（引擎只见 text）');
  // ③ 路由白名单：音视频只认同源 mediaUrl
  const routes = rd('../src/channels/routes.ts');
  assert.ok(/f\.mediaUrl\.startsWith\('\/api\/media\/'\)/.test(routes), '音视频只认 /api/media/ 同源引用（防外链滥用）');
  assert.ok(/isMedia\) return hasMediaUrl/.test(routes), '音视频必须走 mediaUrl（dataUrl 直传体积不经济）');
  // ④ 前端：上传中/失败拦（主对话同款口径）+ mediaUrl 随发送携带 + in 标注「音视频」
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/a\.kind === 'media' && a\.phase === 'uploading'/.test(crv), '还在上传的音视频先别发（等传完）');
  assert.ok(/a\.kind === 'media' && a\.error && !a\.mediaUrl/.test(crv), '上传失败的音视频提示移除重试（绝不静默丢）');
  assert.ok(/a\.kind === 'media' && a\.mediaUrl\)/.test(crv) && /mediaUrl: a\.mediaUrl/.test(crv), 'media 附件以 mediaUrl 随发送携带');
  assert.ok(/f\.mediaUrl \? '音视频' : '文档'/.test(crv), 'in 乐观标注区分「音视频」');
  const api = rd('../../frontend/src/api/channels.ts');
  assert.ok(/mediaUrl\?: string/.test(api), '附件类型带 mediaUrl 字段');
});

test('第十二轮同款·全链接线：停朗读钮+抠图随消息+PPT编辑落库（image-save 泛化）', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  const routes = rd('../src/channels/routes.ts');
  const api = rd('../../frontend/src/api/channels.ts');
  // ① 生成中「■ 停止朗读」（生成继续·与主对话同款）
  assert.ok(/停止朗读（生成继续）/.test(crv) && /title="停止朗读（生成继续）"/.test(crv), '生成中可单独停朗读（生成不受影响·与主对话同款）');
  // ② 抠图：图引用随消息发出（引擎优先认本条带的图·与主对话同款）
  assert.ok(/cutoutImage/.test(crv) && /待抠图\.png/.test(crv), '抠图把图引用随消息发出（旧图也抠得准）');
  // ③ PPT 在线编辑：与主对话同一块 PptEditPanel；产物落库走泛化端点（mime 分流 image/file）
});

// —— T106 · 预览代理属主闸（多租户补漏）——
//   修复前两处实锤：①GET /preview-proxy 的属主判定比的是 **URL 字面第一段**（/^\/api\/media\/([^/]+)\//），
//     攻击者把首段写成自己的、后面用 `../` 横穿到别人目录就能过闸；且 `m &&` 短路让正则不匹配时一道闸都不跑。
//     ②POST /preview-proxy/prepare **一道属主闸都没有**：任何有 studio 权限的同事都能对别人的视频起后台转码，
//     并借回执里的 ready 字段探测别人媒体库里有没有某个文件（存在性泄漏）。
//   修法：路径闸收进 MediaStore.resolveUrlToPath（根内横穿一律不认），属主闸改按**真实落盘路径**判。
test('T106·预览代理属主闸：根内 .. 横穿不认 / 直取他人目录 403 / 本人放行 / prepare 越权 403', async () => {
  const { createStudioRouter } = await import('../src/studio/routes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t106-pp-'));
  try {
    const media = new MediaStore(dir);
    const root = media.directory;
    const mkFile = (seg: string, name: string) => {
      const d = path.join(root, seg, 'video');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, name), 'x');
      return `/api/media/${seg}/video/${name}`;
    };
    const victim = mkFile('u-victim', 'secret.png'); // 用非视频扩展名：放行分支走 302 直通，绝不去 spawn 转码
    const mine = mkFile('u-mallory', 'mine.png');

    // ① 纯函数把根因钉死：根内横穿（解码前/解码后两种写法）一律解析不出路径
    assert.equal(media.resolveUrlToPath('/api/media/u-mallory/../u-victim/video/secret.png'), null, '根内横穿必须不认');
    assert.equal(media.resolveUrlToPath('/api/media/u-mallory/%2e%2e/u-victim/video/secret.png'), null, '判定必须发生在 decodeURIComponent 之后');
    assert.ok(media.resolveUrlToPath(mine), '本人的正常地址照旧解析得出（零回归）');

    // ② 路由行为：公开模式 + 普通用户身份
    const router = createStudioRouter(
      undefined as never, undefined as never, media,
      undefined, undefined, undefined, undefined, undefined,
      { publicMode: true } as never,
    );
    const authMallory = { username: 'mallory', role: 'user', workspaceKey: 'w', profileDir: 'u-mallory', permissions: { studio: true } };
    const authAdmin = { username: 'admin', role: 'admin', workspaceKey: 'w', profileDir: 'default', permissions: { studio: true } };
    /** GET 分支会走 res.redirect/res.end，mockRes 没有——补上，顺便记下重定向目标。 */
    const proxyRes = (auth: unknown) => {
      const res = mockRes(auth) as ReturnType<typeof mockRes> & { redirectedTo?: string; ended?: boolean; redirect(c: number, u: string): void; end(): void };
      res.redirect = (_c: number, u: string) => { res.redirectedTo = u; };
      res.end = () => { res.ended = true; };
      return res;
    };

    // 样本①：首段填自己的、`../` 横穿到受害者目录 → 路径闸先跑，400「只认同源媒体地址」（不是 403，顺序正确）
    const r1 = proxyRes(authMallory);
    runRoute(router, 'get', '/preview-proxy', { query: { src: '/api/media/u-mallory/../u-victim/video/secret.png' }, headers: {} }, r1);
    assert.equal(r1.statusCode, 400, '根内横穿必须在路径闸就被挡下');

    // 样本②：直取他人目录（地址完全合法、就是不是你的）→ 403
    const r2 = proxyRes(authMallory);
    runRoute(router, 'get', '/preview-proxy', { query: { src: victim }, headers: {} }, r2);
    assert.equal(r2.statusCode, 403, '别人的素材一律 403');

    // 样本③：本人自己的素材 → 照旧放行（非视频直通 302 原址·零回归）
    const r3 = proxyRes(authMallory);
    runRoute(router, 'get', '/preview-proxy', { query: { src: mine }, headers: {} }, r3);
    assert.equal(r3.statusCode, 200, '本人素材绝不能被新闸误伤');
    assert.equal(r3.redirectedTo, mine, '非视频直通原地址');

    // 样本④：管理员跨用户照旧放行（运维能力一点不减）
    const r4 = proxyRes(authAdmin);
    runRoute(router, 'get', '/preview-proxy', { query: { src: victim }, headers: {} }, r4);
    assert.equal(r4.statusCode, 200, '管理员跨用户运维能力不许被收窄');

    // 样本⑤：prepare 越权 → 403；本人 → 正常回 ready（不再是「谁都能探测别人有没有这个文件」）
    const r5 = mockRes(authMallory);
    runRoute(router, 'post', '/preview-proxy/prepare', { body: { src: victim } }, r5);
    assert.equal(r5.statusCode, 403, 'prepare 越权必须 403');
    const r6 = mockRes(authMallory);
    runRoute(router, 'post', '/preview-proxy/prepare', { body: { src: mine } }, r6);
    assert.equal(r6.statusCode, 200, '本人 prepare 照旧');
    assert.equal((r6.body as { ready?: unknown }).ready, true, '本人 prepare 正常回 ready');

    // ③ 源码闸：首段字符串比对绝不许回潮；GET 也绝不许挂 requireAuth（<video> 带不了令牌·挂了就黑屏）
    const src = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8');
    assert.ok(!src.includes("/^\/api\/media\/([^/]+)\//"), '首段正则属主判定绝不许回潮');
    assert.ok(src.includes('media.isOwnedBySeg(userSeg, disk)'), 'GET 必须按真实落盘路径判属主');
    assert.ok(src.includes("media.isOwnedPath(pa.profileDir, disk)"), 'prepare 必须补上属主闸');
    assert.ok(!/r\.get\('\/preview-proxy',\s*requireAuth/.test(src), 'GET /preview-proxy 绝不挂 requireAuth');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ★X-05（2026-09-12 审查发现）：老对话里 78 个文件链接点开会 404（Express 那句 Cannot GET 冷冰冰）。
// 修复＝静态托管之后挂 mediaGoneFallback：合法但文件已没的媒体 URL 回一页体面人话（状态仍 404，语义不变）。
test('X-05 死链体面降级：GET 拿人话页（404+「这份文件已不在」），非 GET 照旧裸 404', () => {
  const res = {
    statusCode: 0, type_: '', body_: '', removed: '',
    status(c: number) { this.statusCode = c; return this; },
    type(t: string) { this.type_ = t; return this; },
    send(b: string) { this.body_ = b; return this; },
    end() { return this; },
    removeHeader(name: string) { this.removed = name; },
  };
  mediaGoneFallback({ method: 'GET' } as never, res as never);
  assert.equal(res.statusCode, 404, '状态仍是 404（前端 onerror/缓存/计数语义全照旧）');
  assert.equal(res.removed, 'Content-Disposition', '404 页面不得被当成 Office 附件下载');
  assert.equal(res.type_, 'html', '按 HTML 页给');
  assert.ok(res.body_.includes('这份文件已不在'), '直接点开看到的是人话，不是 Cannot GET');
  assert.ok(!res.body_.includes('Cannot GET'), '绝不带 Express 默认那句');
  const res2 = { statusCode: 0, ended: false, status(c: number) { this.statusCode = c; return this; }, end() { (this as never as { ended: boolean }).ended = true; return this; } };
  mediaGoneFallback({ method: 'POST' } as never, res2 as never);
  assert.equal(res2.statusCode, 404, '非 GET/HEAD 照旧裸 404');
  assert.equal(res2.ended, true);
});

// ★Studio 审查发现①（2026-09-12 深读剪辑内核·高危）：receiveMultiFileBody 在「字节比声明少 / 客户端断流」
//   时永久挂死——正在写的流从没 end 就永远没 close，Promise.all(finishes) 整段挂起，「素材数据不完整」400
//   分支实际不可达，tmp 目录与句柄只漏不收。修复＝提前收尾时销毁当前写流。本条行为级真跑（挂死会超时炸出来）。
test('Studio 接收器：字节比声明少（断流）→ 如实 400 且绝不挂死', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-recv-'));
  try {
    const header = JSON.stringify({ files: [{ ext: 'webm', bytes: 100 }] }) + '\n';
    const body = Buffer.concat([Buffer.from(header, 'utf8'), Buffer.from('short')]); // 声明 100 字节、只来 5
    const r = await Promise.race([
      receiveMultiFileBody(Readable.from([body]), tmp),
      new Promise((_, rej) => setTimeout(() => rej(new Error('接收器挂死了（5 秒没回来）')), 5000)),
    ]) as { ok: boolean; status?: number; error?: string };
    assert.equal(r.ok, false, '字节不够必须如实失败');
    assert.equal(r.status, 400);
    assert.match(String(r.error), /不完整/, '失败原因必须说清是「数据不完整」（原先这分支因挂死根本到不了）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Studio 接收器：字节比声明多（请求撒谎）→ 如实 400 且照常返回', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-recv-'));
  try {
    const header = JSON.stringify({ files: [{ ext: 'webm', bytes: 3 }] }) + '\n';
    const body = Buffer.concat([Buffer.from(header, 'utf8'), Buffer.from('0123456789')]); // 声明 3、来 10
    const r = await Promise.race([
      receiveMultiFileBody(Readable.from([body]), tmp),
      new Promise((_, rej) => setTimeout(() => rej(new Error('接收器挂死了')), 5000)),
    ]) as { ok: boolean; status?: number; error?: string };
    assert.equal(r.ok, false);
    assert.match(String(r.error), /比声明的多/, '多出字节要如实报「撒谎」');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Studio 接收器：正常两份素材（含一段 0 字节空件）→ 全落盘、路径齐、零回归', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-recv-'));
  try {
    const a = Buffer.from('AAA');
    const b = Buffer.from('BBBBB');
    const header = JSON.stringify({ files: [{ ext: 'webm', bytes: 3 }, { ext: 'webm', bytes: 0 }, { ext: 'mp4', bytes: 5 }] }) + '\n';
    const r = await receiveMultiFileBody(Readable.from([Buffer.concat([Buffer.from(header, 'utf8'), a, b])]), tmp) as { ok: boolean; srcPaths?: string[] };
    assert.equal(r.ok, true, '合法请求必须照常成功（零回归）');
    assert.equal(r.srcPaths!.length, 3);
    assert.equal(fs.readFileSync(r.srcPaths![0], 'utf8'), 'AAA');
    assert.equal(fs.readFileSync(r.srcPaths![2], 'utf8'), 'BBBBB');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ★Studio 审查发现③（2026-09-12 深读剪辑内核·高危）：单素材导出原先把 cues/segments 塞查询串，
//   撞 Node 16KB 头上限（431·「录屏→自动字幕→导出」5 分钟必炸）。修复＝参数走请求体首行 _params（头行+字节线规），
//   后端两路都认。下面把剥头器三态钉死：认出才剥、认不出逐字节奉还（零回归命门）、正文一个字节不丢。
test('Studio ③·peelParamsHeader：认出 _params 头 → 参数剥出、正文从换行后一字不丢', async () => {
  const video = Buffer.from('WEBM-BYTES-假装是录像\x00\x01\x02');
  const head = JSON.stringify({ _params: { segments: [[0, 5]], cues: [{ start: 0, end: 1, text: '你好' }] } }) + '\n';
  const { params, rest } = await peelParamsHeader(Readable.from([Buffer.from(head), video]));
  assert.deepEqual(params.segments, [[0, 5]], '参数剥出来了');
  assert.equal((params.cues as Array<{ text: string }>)[0].text, '你好');
  let got = Buffer.alloc(0);
  for await (const c of rest) got = Buffer.concat([got, c as Buffer]);
  assert.ok(got.equals(video), '正文必须逐字节等于原录像（剥头绝不吃字节）');
});

test('Studio ③·peelParamsHeader：纯二进制（老客户端查询串路线）→ 认不出就全量奉还、参数为空', async () => {
  const bin = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff, 0x0a]), Buffer.from('webm 二进制里恰好有 0x0A 又怎样')]);
  const { params, rest } = await peelParamsHeader(Readable.from([bin]));
  assert.deepEqual(params, {}, '不是 _params 头 → 参数必须为空（录像绝不能被啃一口）');
  let got = Buffer.alloc(0);
  for await (const c of rest) got = Buffer.concat([got, c as Buffer]);
  assert.ok(got.equals(bin), '二进制全量逐字节奉还（含其中的 0x0A）');
});

test('Studio ③·peelParamsHeader：JSON 头但无 _params → 照样全量奉还（只认 _params 一种记号）', async () => {
  const buf = Buffer.from(JSON.stringify({ files: [{ ext: 'webm', bytes: 3 }] }) + '\nAAA');
  const { params, rest } = await peelParamsHeader(Readable.from([buf]));
  assert.deepEqual(params, {});
  let got = Buffer.alloc(0);
  for await (const c of rest) got = Buffer.concat([got, c as Buffer]);
  assert.ok(got.equals(buf), '无 _params 记号的 JSON 头也不许被吃掉（多素材线规的头就长这样）');
});
