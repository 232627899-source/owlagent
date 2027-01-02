/**
 * 回归门禁·按域拆分（T51·2026-09-03）：本文件自原 test/regression.test.ts **纯搬移**而来（定时任务/队列类）。
 * test 块一字未改；文件头 import 区整体照搬（允许多余）；共享 helper 在 test/regression-helpers.ts。
 * 运行：在 apps/backend 下 `npm test`（或 `npx tsx --test test/regression-jobs.test.ts`）。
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

import { redact, initFileLog, closeFileLog, createLogger } from '../src/core/logger.js';
import { shouldProxy } from '../src/core/proxy.js';
import { cronMatches, fireKey, nextRun } from '../src/jobs/cron.js';
import { MediaStore, MIN_IMAGE_BYTES } from '../src/media/store.js';
import { createMediaGuard, MEDIA_SESSION_COOKIE } from '../src/media/guard.js';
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
import { JobsStore, normalizeJobText, duplicateJobNotice } from '../src/jobs/store.js';
import { handleTodoEvent } from '../src/chat/job-tool-events.js';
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
} from './regression-helpers.js';



// —— 血泪 #44：定时任务按北京时间判定，绝不按 UTC（否则"早 8 点"会变"晚 8 点"）——
test('cronMatches 按北京时间判定（16:00 UTC 即次日 00:00 京时）', () => {
  const d = new Date('2023-12-31T16:00:00Z'); // = 2024-01-01 00:00 北京
  assert.equal(cronMatches('0 0 * * *', d), true, '京时午夜应匹配 “0 0”');
  assert.equal(cronMatches('0 16 * * *', d), false, '绝不能按 UTC 的 16 点去匹配');
});

test('fireKey 用北京时间生成同分钟去重键', () => {
  const d = new Date('2023-12-31T16:00:00Z');
  assert.equal(fireKey(d), '2024-01-01T00:00', '去重键应是京时 YYYY-MM-DDTHH:mm');
});

test('cronMatches 支持步长语法 */15', () => {
  assert.equal(cronMatches('*/15 * * * *', new Date('2023-12-31T16:00:00Z')), true); // 京时 00 分
  assert.equal(cronMatches('*/15 * * * *', new Date('2023-12-31T16:07:00Z')), false); // 京时 07 分
});

test('nextRun 算出的下一次触发也是北京时间', () => {
  const from = new Date('2024-01-01T00:30:00Z'); // 京时 08:30
  const next = nextRun('0 9 * * *', from); // 每天京时 09:00
  assert.ok(next !== undefined, '一年内应能算出下一次');
  assert.equal(fireKey(new Date(next as number)), '2024-01-01T09:00');
});

// —— 标准 cron「日(dom)/周(dow)」语义：两者都受限时取“或”，只受限一边时该边必须命中 ——
//    著名 footgun：把“或”改成“与”会让“每月 1 号或每周一”这类规则漏跑；这里把四个分支钉死。
test('cronMatches 日与周都受限时取“或”（任一命中即触发）', () => {
  const cron = '0 0 1 * 1'; // 京时「每月 1 号」或「每周一」的 00:00
  const thu1 = new Date('2024-01-31T16:00:00Z'); // 京时 2024-02-01（周四）：是 1 号、非周一
  const mon5 = new Date('2024-02-04T16:00:00Z'); // 京时 2024-02-05（周一）：非 1 号、是周一
  const thu8 = new Date('2024-02-07T16:00:00Z'); // 京时 2024-02-08（周四）：都不是
  assert.equal(cronMatches(cron, thu1), true, '仅“日”命中也应触发（或语义）');
  assert.equal(cronMatches(cron, mon5), true, '仅“周”命中也应触发（或语义）');
  assert.equal(cronMatches(cron, thu8), false, '日与周都不命中才不触发');
});

test('cronMatches 只受限一边时该边必须命中（另一边为 * 不放水）', () => {
  const cron = '0 0 5 * *'; // 京时每月 5 号 00:00（周不限）
  const dom5 = new Date('2024-02-04T16:00:00Z'); // 京时 2024-02-05：是 5 号
  const dom8 = new Date('2024-02-07T16:00:00Z'); // 京时 2024-02-08：非 5 号
  assert.equal(cronMatches(cron, dom5), true);
  assert.equal(cronMatches(cron, dom8), false, '周为 * 不等于“谁都触发”，日仍须命中');
});

// —— 标准 cron「周日 = 0 = 7」：智能助手按“标准 cron”把「每周日」生成 `* * * * 7` 完全合法，
//    而 getUTCDay() 只给 0..6；若不认 7=周日，这类任务界面显示「每周日」却永远不触发（静默漏跑）。
//    前端 parseCron/humanSchedule 早已按 %7 归一，后端匹配必须对齐；同时不能把周日错塞进工作日等区间。
test('cronMatches 认 dow=7 为周日（与 0 等价），且不误伤其它日/区间', () => {
  const sun = new Date('2026-07-19T01:00:00Z'); // 京时 2026-07-19 09:00 周日
  const sat = new Date('2026-07-18T01:00:00Z'); // 京时 周六
  const mon = new Date('2026-07-20T01:00:00Z'); // 京时 周一
  assert.equal(cronMatches('0 9 * * 7', sun), true, 'dow=7 应命中周日');
  assert.equal(cronMatches('0 9 * * 7', sat), false, 'dow=7 绝不命中周六');
  assert.equal(cronMatches('0 9 * * 7', mon), false, 'dow=7 绝不命中周一');
  assert.equal(cronMatches('0 9 * * 0', sun), true, 'dow=0 仍命中周日（不回退）');
  assert.equal(cronMatches('0 9 * * 5-7', sun), true, '范围 5-7 含 7 应命中周日');
  assert.equal(cronMatches('0 9 * * 5-7', sat), true, '范围 5-7 应命中周六');
  assert.equal(cronMatches('0 9 * * 0,7', sun), true, '清单含 7 应命中周日');
  assert.equal(cronMatches('0 9 * * 1-5', sun), false, '工作日 1-5 绝不因归一把周日算进来');
  assert.equal(nextRun('0 9 * * 7', new Date('2026-07-15T01:00:00Z')), sun.getTime(), 'nextRun 应落到最近的周日');
});

// ★全链超时兜底门禁（2026-08-30）：2026-08-29 真机「媒体下载挂起堵死通道队列」的坑当时只修了企微四处——
//   本轮全链扫描又抓出钉钉 10 处/个人微信 1 处/企微质检 1 处裸奔 fetch，全部补上（控制面 30s·下载 60s·上传 120s）。
//   门禁：Node 侧 fetch 一律要带超时（signal/timeout），谁新增裸 fetch 当场红（browser/ 的爬虫注入 JS 除外·外层 evalJs 有超时）。
test('全链超时门禁：Node 侧 fetch 必须带 signal/timeout（防挂起连接堵死通道队列）', () => {
  const rootDir = new URL('../src/', import.meta.url);
  const naked: string[] = [];
  const walk = (dir: URL): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const u = new URL(e.name + (e.isDirectory() ? '/' : ''), dir);
      if (e.isDirectory()) {
        if (e.name === 'browser') continue; // 爬虫注入页面的 JS（模板串内 fetch·外层 evalJs 已有超时）
        walk(u);
        continue;
      }
      if (!e.name.endsWith('.ts')) continue;
      const src = fs.readFileSync(u, 'utf8').replace(/\r\n/g, '\n');
      let idx = 0;
      while ((idx = src.indexOf('await fetch(', idx)) >= 0) {
        const seg = src.slice(idx, idx + 600);
        if (!seg.includes('signal') && !seg.toLowerCase().includes('timeout')) {
          naked.push(`${u.href.split('/src/')[1]}:${src.slice(0, idx).split('\n').length}`);
        }
        idx += 12;
      }
    }
  };
  walk(rootDir);
  assert.deepEqual(naked, [], `发现无超时的 fetch（挂起连接会堵死通道队列·补 signal: AbortSignal.timeout(N)）：${naked.join(', ')}`);
});

// —— 补发去重（2026-08-31 用户真机「同一份 Word 被补发两次」）：同一份产物（内容哈希）48h 内绝不再二次投递——
test('补发去重：内容哈希记送达→入队跳过/drain 过滤双闸，「再发我一遍」直发不受限，TTL 过期放行', async () => {
  const { PendingDeliveryStore } = await import('../src/jobs/pending-delivery.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-pd-dedupe-'));
  try {
    const store = new PendingDeliveryStore(dir);
    const ref = { kind: 'file' as const, url: '/api/media/u-x/files/a.docx', name: 'a.docx', hash: 'h-abc' };
    // ① 未送达过：入队正常
    store.enqueue('admin', 'wecom', { text: '', files: [ref] });
    assert.strictEqual(store.drain('admin', 'wecom').length, 1, '未送达过的产物正常入队');
    // ② 记送达后：同 hash 入队被跳过（一份产物绝不再排队二次投递）
    store.markDelivered('h-abc', 'admin', 'wecom');
    store.enqueue('admin', 'wecom', { text: '', files: [ref] });
    assert.strictEqual(store.drain('admin', 'wecom').length, 0, '已送达的产物不再入队（去重闸①）');
    // ③ drain 过滤：队列里原有的已送达产物被滤掉（去重闸②）
    store.enqueue('admin', 'wecom', { text: '', files: [{ ...ref, hash: 'h-new' }] });
    store.markDelivered('h-new', 'admin', 'wecom'); // 入队后才送达（直发路径记的）
    const items = store.drain('admin', 'wecom');
    assert.strictEqual(store.filterUndelivered(items[0].files || []).length, 0, 'drain 后已送达的产物被滤掉');
    // ④ 「再发我一遍」的直发不受限：直发路径根本不经队列（去重只管补发路径）
    //   （语义钉：filterUndelivered 只用于 drain 侧；r.files 直发永不调它）
    // ⑤ 不同 hash 互不误伤
    assert.ok(!store.isDeliveredRecently('h-other', 'admin', 'wecom'), '不同产物互不误伤');
    assert.ok(store.isDeliveredRecently('h-abc', 'admin', 'wecom'), '已送达的能认出来');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // ⑥ 网关接线钉：四网关 drain 都走公共消费骨架 gateway-drain（T54 收口·去重 filterUndelivered 与送达 markDelivered 在公共件单一真源）；
  //    企微产物送达按内容哈希记在自家 deliverProducts（其补发不走公共 push 路径），故企微另查 markDelivered 仍在。
  const drainSrc = fs.readFileSync(new URL('../src/channels/gateway-drain.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/filterUndelivered/.test(drainSrc), '公共消费骨架必须过 filterUndelivered（去重闸②）');
  assert.ok(/markDelivered/.test(drainSrc), '公共消费骨架发送成功必须 markDelivered（记送达）');
  for (const [f, label] of [
    ['../src/channels/wecom-gateway.ts', '企微'],
    ['../src/channels/dingtalk-gateway.ts', '钉钉'],
    ['../src/channels/wechat-gateway.ts', '个人微信'],
    ['../src/channels/feishu-gateway.ts', '飞书'],
  ] as const) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(/drainPendingDeliveries\(/.test(src), `${label}：补发必须走公共消费骨架（drain 去重/送达在公共件）`);
  }
  const wecomSrc = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/markDelivered\(contentHash\(buf\)\)/.test(wecomSrc), '企微：产物发送成功必须 markDelivered(contentHash(buf))（记送达）');
});

// —— T141 补发队列「先发后删 + 过期/迟到标注 + 归档不丢」（2026-09-05）：命门是**绝不丢一条该发的**——
//    发出去了才出队、发失败原位留着重试、放太久的不刷屏但原文一个字都不删（全在归档、一句「补发」全取回）。
test('T141 补发队列：失败保留/成功才出队/超次数归档/第 51 条不丢/同名折叠不丢字/过期不推原文/归档可查可重发/drain 零回归', async () => {
  const { PendingDeliveryStore, buildExpiredNotice, collapseSameJob, latePrefix } = await import('../src/jobs/pending-delivery.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t141-pd-'));
  try {
    const st = new PendingDeliveryStore(dir);
    const day = 86400_000;

    // ① 文本发失败 → 原位保留、attempts 累加、记着人话原因（此前是「取出即清空」，发不出去就永远没了）
    st.enqueue('boss', 'wecom', { text: '早报正文一', name: '每日早报' });
    const p1 = st.peek('boss', 'wecom');
    assert.strictEqual(p1.length, 1, 'peek 只读不清空');
    st.fail('boss', 'wecom', p1[0].id!, '网络炸了');
    const p2 = st.peek('boss', 'wecom');
    assert.strictEqual(p2.length, 1, '发失败的件必须原位保留（先发后删）');
    assert.strictEqual(p2[0].attempts, 1, 'attempts 累加');
    assert.ok((p2[0].lastError || '').includes('网络炸了'), '失败原因如实记着');

    // ② 真发出去了才 ack 出队，且不会重发
    st.ack('boss', 'wecom', [p2[0].id!]);
    assert.strictEqual(st.peek('boss', 'wecom').length, 0, 'ack 后出队');
    assert.strictEqual(st.peek('boss', 'wecom').length, 0, '出队后不再重发');

    // ③ 产物发失败 → 引用仍在队列（绝不「还没送到就先把引用扔了」）
    st.enqueue('boss', 'wecom', { text: '带产物', files: [{ kind: 'file', url: '/api/media/boss/files/a.docx', name: 'a.docx', hash: 'h-t141-1' }] });
    const p3 = st.peek('boss', 'wecom');
    st.fail('boss', 'wecom', p3[0].id!, '上传失败');
    assert.strictEqual(st.peek('boss', 'wecom')[0].files!.length, 1, '产物发失败→引用仍在队列');

    // ④ 连败到上限 → 归档 + 出队；归档里是**完整原文**（可查可重发，不是丢弃）
    for (let i = 0; i < 4; i++) st.fail('boss', 'wecom', p3[0].id!, '还是失败');
    assert.strictEqual(st.peek('boss', 'wecom').length, 0, '连败到上限后出队');
    const arch = st.listArchived('boss', 'wecom');
    assert.strictEqual(arch.length, 1);
    assert.strictEqual(arch[0].reason, 'max-attempts');
    assert.strictEqual(arch[0].text, '带产物', '超次数的件原文一字不少地进归档');

    // ⑤ 第 51 条入队 → 队列 50 条，被挤出的最旧那条进归档、原文可读（此前直接 splice 丢弃）
    for (let i = 1; i <= 51; i++) st.enqueue('boss', 'ovf', { text: `第 ${i} 条`, name: `n${i}` });
    assert.strictEqual(st.peek('boss', 'ovf').length, 50, '队列上限 50');
    const ovf = st.listArchived('boss', 'ovf');
    assert.strictEqual(ovf.length, 1);
    assert.strictEqual(ovf[0].reason, 'queue-overflow');
    assert.strictEqual(ovf[0].text, '第 1 条', '被挤出的最旧件原文一字不少');

    // ⑥ 同任务 3 份 → 只推最新 1 份（带「迟到 N 天」标注），旧份各留一行摘要 + 全文进归档（折叠也不丢内容）
    const now = Date.now();
    const items = [
      { text: '前天的早报内容ABCDEFG', name: '每日早报', at: now - 3 * day, id: 'i1' },
      { text: '昨天的早报内容HIJKLMN', name: '每日早报', at: now - 2 * day, id: 'i2' },
      { text: '今天的早报内容OPQRSTU', name: '每日早报', at: now - 1 * day, id: 'i3' },
      { text: '没有任务名的件', at: now - 5 * day, id: 'i4' },
    ];
    const c = collapseSameJob(items, now);
    assert.deepEqual(c.keep.map((x) => x.id), ['i3', 'i4'], '同名只留最新那份；无任务名的件一律不折叠（宁可全推）');
    assert.deepEqual(c.folded.map((x) => x.id), ['i1', 'i2']);
    assert.match(latePrefix(c.keep[0].at, now), /月 \d+ 日到点·迟到 1 天/, '迟到必须如实标注，绝不假装准时');
    assert.ok(c.digest.includes('前天的早报内容ABCDEFG'), '折叠摘要必须带得出旧份正文（折叠≠丢内容）');
    assert.ok(c.digest.includes('昨天的早报内容HIJKLMN'));

    // ⑦ 过期件：合并提示**绝不带原文**，但必须点名是哪几份 + 告诉用户怎么取回
    const notice = buildExpiredNotice([{ text: '这是一份很久以前的产出正文', name: '周报', at: now - 10 * day }]);
    assert.ok(!notice.includes('这是一份很久以前的产出正文'), '合并提示绝不刷原文');
    assert.ok(notice.includes('周报') && notice.includes('补发'), '提示必须可寻址（哪一份）+ 可取回（回「补发」）');

    // ⑧ 启动期一次性过期归档：过期的移进归档、新鲜的留着；归档里两条原文都读得回
    st.enqueue('boss', 'swp', { text: '通知类的老产出', kind: 'notify', name: 'n1', expiresAt: now - day });
    st.enqueue('boss', 'swp', { text: '早报类的老产出', kind: 'brief', name: 'n2', expiresAt: now - day });
    st.enqueue('boss', 'swp', { text: '新鲜的产出', name: 'n3' });
    const sw = st.sweepExpired();
    assert.strictEqual(sw.archived, 2, '两条过期件被归档');
    assert.strictEqual(st.peek('boss', 'swp').length, 1, '新鲜的件原样留在队列');
    const swArch = st.listArchived('boss', 'swp');
    assert.deepEqual(swArch.map((x) => x.text).sort(), ['早报类的老产出', '通知类的老产出'].sort(), '归档一条不少、原文一字不缺');

    // ⑧b Y-03（2026-09-11 审查发现）：无 expiresAt 的旧格式件（6 月底的旧账只有 text+at）先前永远扫不走——
    //   按「入队时刻 + 类型默认 TTL」补算后本轮即归档，原文一字不丢、回「补发」可取回；绝不真删。
    const legacyAt = now - 81 * day;
    st.enqueue('boss', 'swp', { text: '旧格式遗留件', name: 'legacy' });
    {
      // 把刚入队的件手工改回旧格式（抹掉 kind/expiresAt/attempts——9/4 前的真实数据就长这样）。
      // 直接改磁盘上的队列文件（不碰 store 内部形状）：读出→改→写回，让 store 重新 load 到旧格式件。
      const file = path.join(dir, 'pending-delivery.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { queues?: Record<string, Array<Record<string, unknown>>> };
      const queue = raw.queues?.['boss::swp'] || [];
      const idx = queue.findIndex((x) => x.name === 'legacy');
      if (idx >= 0) {
        delete queue[idx].expiresAt;
        delete queue[idx].kind;
        delete queue[idx].attempts;
        queue[idx].at = legacyAt;
        fs.writeFileSync(file, JSON.stringify(raw));
      }
      assert.ok(idx >= 0, '刚入队的件必须在盘上找得到（找不到说明测试没改成）');
    }
    const sw2 = st.sweepExpired();
    assert.strictEqual(sw2.archived, 1, '旧格式件（无保质期）也必须被扫进归档');
    assert.strictEqual(st.listArchived('boss', 'swp').find((x) => x.text === '旧格式遗留件')?.text, '旧格式遗留件', '旧件原文在归档里一字不少');

    // ⑨ 超长正文绝不丢字（>8000 字溢出到 blob，读回是全文而不是被砍掉尾巴的 8000 字）
    const big = '龙'.repeat(12000);
    st.enqueue('boss', 'big', { text: big, name: '长文' });
    const bp = st.peek('boss', 'big');
    assert.strictEqual(bp[0].text.length, 12000, '超长正文必须全文回填（此前 8000 字之后永远看不到）');
    st.archive('boss', 'big', bp[0].id!, 'user-cleared');
    assert.strictEqual(st.listArchived('boss', 'big')[0].text.length, 12000, '归档也读得回全文');

    // ⑩ 回「补发」逐条取回最老的；取完为止（recallAll 一次全给）
    for (const t of ['甲', '乙', '丙']) {
      st.enqueue('boss', 'rc', { text: t, name: 'r' });
      const q = st.peek('boss', 'rc');
      st.archive('boss', 'rc', q[0].id!, 'expired');
    }
    for (const expected of ['甲', '乙', '丙']) {
      const recalled = st.recallOldest('boss', 'rc');
      assert.strictEqual(recalled?.text, expected);
      st.markRecalled('boss', 'rc', [recalled!.id!]);
    }
    assert.strictEqual(st.recallOldest('boss', 'rc'), null, '取完就如实说没有了');
    for (const t of ['A', 'B', 'C']) {
      st.enqueue('boss', 'ra', { text: t, name: 'r' });
      const q = st.peek('boss', 'ra');
      st.archive('boss', 'ra', q[0].id!, 'expired');
    }
    const recalledAll = st.recallAll('boss', 'ra');
    assert.deepEqual(recalledAll.map((x) => x.text), ['A', 'B', 'C'], '「全部补发」一次全给（不设条数上限）');
    st.markRecalled('boss', 'ra', recalledAll.map((x) => x.id!));

    // ⑪ 面板「清除」＝移入归档，绝不真删；「重新补发」把它塞回队列
    st.enqueue('boss', 'rm', { text: '要清除的正文', name: 'x' });
    const rmId = st.peek('boss', 'rm')[0].id!;
    assert.ok(st.remove('boss', 'rm', rmId));
    assert.strictEqual(st.peek('boss', 'rm').length, 0);
    assert.strictEqual(st.listArchived('boss', 'rm')[0].reason, 'user-cleared');
    assert.strictEqual(st.listArchived('boss', 'rm')[0].text, '要清除的正文', '清除＝归档，原文还在');
    assert.ok(st.requeue('boss', 'rm', rmId), '归档件可以重新补发');
    assert.strictEqual(st.peek('boss', 'rm').length, 1);
    assert.strictEqual(st.peek('boss', 'rm')[0].attempts, 0, '重新补发必须把失败次数归零');
    assert.strictEqual(st.listArchived('boss', 'rm').length, 0);

    // ⑫ 老 drain() 行为逐字节不变（四网关与既有单测还在用）
    st.enqueue('boss', 'dr', { text: '一' });
    st.enqueue('boss', 'dr', { text: '二' });
    assert.strictEqual(st.drain('boss', 'dr').length, 2, 'drain 取出即清空（老行为零回归）');
    assert.strictEqual(st.drain('boss', 'dr').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T141 路由：GET /api/jobs/pending 计数＝队列长度；清除＝归档且不再补发；/pending 必须注册在 /:id 之前', async () => {
  const { createJobsRouter } = await import('../src/jobs/routes.js');
  const { JobsStore } = await import('../src/jobs/store.js');
  const { PendingDeliveryStore } = await import('../src/jobs/pending-delivery.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t141-routes-'));
  try {
    const pending = new PendingDeliveryStore(dir);
    for (const t of ['一', '二', '三']) pending.enqueue('boss', 'wecom', { text: t, name: '每日早报' });
    const router = createJobsRouter(new JobsStore(dir), {} as never, pending);
    const auth = { username: 'boss', workspaceKey: 'boss', profileDir: 'boss' };

    const res1 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'get', '/pending'), {}, res1);
    const b1 = res1.body as { total: number; archivedCount: number; queues: Array<{ platform: string; count: number; items: Array<{ id: string; preview?: string; text?: string }> }> };
    assert.strictEqual(b1.total, 3, '面板计数 ＝ 队列长度');
    assert.strictEqual(b1.queues[0].count, 3);
    assert.strictEqual(b1.queues[0].platform, 'wecom');
    assert.ok(b1.queues[0].items.every((x) => typeof x.preview === 'string' && x.text === undefined), '队列项只给预览（省流），全文在归档项里给');

    const gone = b1.queues[0].items[0].id;
    const res2 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'delete', '/pending/:id'), { params: { id: gone } }, res2);
    assert.deepEqual(res2.body, { ok: true });

    const res3 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'get', '/pending'), {}, res3);
    const b3 = res3.body as { total: number; archivedCount: number; archived: Array<{ text?: string; reason?: string }> };
    assert.strictEqual(b3.total, 2);
    assert.strictEqual(b3.archivedCount, 1);
    assert.strictEqual(b3.archived[0].reason, 'user-cleared');
    assert.strictEqual(b3.archived[0].text, '一', '归档项必须带全文（面板要能读回原文）');
    assert.strictEqual(pending.drain('boss', 'wecom').length, 2, '被清除的那条不再补发');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 路由顺序闸：'/pending' 必须先于 '/:id' 注册，否则被 :id 吞掉（这是本卡最容易踩的坑）。
  const routesSrc = fs.readFileSync(new URL('../src/jobs/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(routesSrc.indexOf("'/pending'") >= 0 && routesSrc.indexOf("'/pending'") < routesSrc.indexOf("'/:id'"), "GET '/pending' 必须注册在 '/:id' 之前");
});

// ============ ★T142 登记查重 / 删任务留归档 / 立即运行归队（用户：别把同一件事登记成三条；删了的也要查得到）============
test('T142 登记查重·JobsStore：同计划同名不重复登记；换计划照常新建；force 强制再建一条；相近但不同绝不吞掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t142-dedup-'));
  try {
    const store = new JobsStore(dir);
    const base = { name: '每日早报', schedule: '0 8 * * *', prompt: '汇总昨天要点' };
    const a = store.create('k1', base)!;
    const b = store.create('k1', base)!;
    assert.strictEqual(store.list('k1').length, 1, '同一件事登记第二遍 → 任务数 +0');
    assert.strictEqual(b.id, a.id, '返回既有那条（幂等）');
    assert.strictEqual(store.create('k1', { ...base, schedule: '0 9 * * *' }) !== null, true);
    assert.strictEqual(store.list('k1').length, 2, '计划不同＝两件事，照常新建');
    // ★铁律 0：绝不用"子串互含"拦人——「写周报」与「写周报并抄送张总」是两条不同的任务
    const weekly = '每天早上8点把昨天的进展写成周报';
    store.create('k1', { name: '周报', schedule: '0 8 * * 1', prompt: weekly });
    const more = store.create('k1', { name: '周报抄送', schedule: '0 8 * * 1', prompt: weekly + '并抄送张总' })!;
    assert.strictEqual(store.list('k1').filter((j) => j.schedule === '0 8 * * 1').length, 2, '互含只是相近，必须建得出第二条');
    assert.ok(more.id);
    assert.ok(store.findSimilar('k1', { name: 'x', schedule: '0 8 * * 1', prompt: weekly }), 'findSimilar 认得出相近（只提示、不拦）');
    // force：用户明确说"确实再加一条" → 照建不误（强制路径永远留着）
    const n0 = store.list('k1').length;
    store.create('k1', base, { force: true });
    assert.strictEqual(store.list('k1').length, n0 + 1, 'force 必须真的再建一条');
    // 归一化尺：去空白 / 剥引号标点（与引擎 tools._norm_job_text 同一把尺）
    assert.strictEqual(normalizeJobText('「每日 早报」'), normalizeJobText('每日早报'));
    assert.notStrictEqual(normalizeJobText('每天8点写周报'), normalizeJobText('每天8点写周报并抄送张总'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 判重池边界：已完成的一次性不挡新建；manual 待办不参与判重；暂停中的任务算重复（回执注明已暂停）；一次性按触发时刻 60 秒窗', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t142-pool-'));
  try {
    const store = new JobsStore(dir);
    const now = Date.now();
    // ① 已完成的一次性绝不挡住新建（跑完的就是跑完了）
    const once = store.create('k1', { name: '提醒吃药', schedule: '', prompt: '提醒我吃药', runAt: now + 30 * 60_000 })!;
    store.setCompleted('k1', once.id);
    const again = store.create('k1', { name: '提醒吃药', schedule: '', prompt: '提醒我吃药', runAt: now + 30 * 60_000 })!;
    assert.notStrictEqual(again.id, once.id, '跑完的一次性绝不挡住下一次登记');
    // ② 一次性触发时刻差 2 小时＝两回事
    const far = store.create('k1', { name: '提醒吃药', schedule: '', prompt: '提醒我吃药', runAt: now + 150 * 60_000 })!;
    assert.notStrictEqual(far.id, again.id, '今晚 8 点与明晚 8 点是两件事');
    // ③ manual 待办自有幂等，不进定时任务判重池
    store.addManualTask('k1', '买菜');
    assert.strictEqual(store.findDuplicate('k1', { name: '买菜', schedule: '', prompt: '买菜' }), undefined);
    // ④ 暂停中的任务仍算重复（但回执要注明「已暂停」，让用户知道为什么没建）
    const paused = store.create('k1', { name: '周会纪要', schedule: '0 18 * * 5', prompt: '整理周会纪要' })!;
    store.setEnabled('k1', paused.id, false);
    const dup = store.findDuplicate('k1', { name: '周会纪要', schedule: '0 18 * * 5', prompt: '整理周会纪要' });
    assert.strictEqual(dup?.id, paused.id);
    assert.ok(duplicateJobNotice(dup!).includes('已暂停'), '暂停中的重复要讲清楚（否则用户以为任务丢了）');
    assert.ok(duplicateJobNotice(dup!).includes('没有重复登记'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 删任务留归档：删除＝移入归档（含全部运行历史），可查可彻底清；归档不占任务数上限；删待办同链一起归档', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t142-archive-'));
  try {
    const store = new JobsStore(dir);
    const j = store.create('k1', { name: '每日早报', schedule: '0 8 * * *', prompt: '汇总' })!;
    store.recordRun('k1', j.id, { at: Date.now(), status: 'ok', summary: '早报已发' });
    assert.strictEqual(store.remove('k1', j.id), true);
    assert.strictEqual(store.list('k1').length, 0);
    const arc = store.listArchived('k1');
    assert.strictEqual(arc.length, 1, '删掉的任务要留档可查');
    assert.strictEqual(arc[0].history.length, 1, '**绝不连历史一起抹掉**');
    assert.strictEqual(arc[0].history[0].summary, '早报已发');
    // 落盘复原后归档仍在（不是内存里的假象）
    assert.strictEqual(new JobsStore(dir).listArchived('k1').length, 1);
    // 归档不占 MAX_JOBS 名额
    for (let i = 0; i < 30; i++) {
      const t = store.create('k1', { name: '任务' + i, schedule: '0 8 * * *', prompt: '做事' + i })!;
      store.remove('k1', t.id);
    }
    assert.ok(store.create('k1', { name: '新任务', schedule: '0 7 * * *', prompt: '照样建得出' }), '归档不占名额');
    // 删待办也走同一条归档（改一处先摸全链）
    const todo = store.addManualTask('k1', '买菜')!;
    assert.strictEqual(store.removeManualTask('k1', '买菜'), true);
    assert.ok(store.listArchived('k1').some((x) => x.id === todo.id), '删待办同样进归档，绝不硬删丢数据');
    // 彻底清（用户明确要清才调）
    assert.strictEqual(store.purgeArchived('k1', todo.id), true);
    assert.strictEqual(store.listArchived('k1').some((x) => x.id === todo.id), false);
    assert.strictEqual(store.purgeArchived('k1', '不存在'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 运行记录扩两态：incomplete 照记一次运行（不计失败也不冒充成功）；expired 与 dueAt/attemptId 原样落盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t142-status-'));
  try {
    const store = new JobsStore(dir);
    const j = store.create('k1', { name: '季报', schedule: '0 8 * * *', prompt: '出报表' })!;
    const due = Date.now() - 5 * 60_000;
    store.recordRun('k1', j.id, { at: Date.now(), status: 'incomplete', summary: '你想要哪个季度的？', dueAt: due, attemptId: 'att_x' });
    const after = store.get('k1', j.id)!;
    assert.strictEqual(after.lastRun?.status, 'incomplete');
    assert.strictEqual(after.lastRun?.dueAt, due, '「本应几点」要留在运行记录里，面板才标得出迟到');
    assert.strictEqual(after.lastRun?.attemptId, 'att_x');
    assert.strictEqual(after.runCount, 1, '跑过就是跑过（incomplete 不是没跑）');
    store.recordRun('k1', j.id, { at: Date.now(), status: 'expired', summary: '本应…未跑' });
    assert.strictEqual(store.get('k1', j.id)?.lastRun?.status, 'expired');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 路由：建任务撞重回 existing + 提示语；force 照建；GET /archive 可查可清且必须先于 /:id 注册；立即运行默认异步、?wait=1 保同步', async () => {
  const { createJobsRouter } = await import('../src/jobs/routes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t142-routes-'));
  try {
    const store = new JobsStore(dir);
    const calls: Array<{ id: string; background?: boolean }> = [];
    const scheduler = {
      runNow: async (_k: string, id: string, opts?: { background?: boolean }) => {
        calls.push({ id, background: opts?.background });
        return opts?.background ? { ok: true, attemptId: 'att_bg' } : { ok: true, summary: '同步跑完了' };
      },
      // frontend-u-01：建/改/停启后路由会当场调它重算 nextRun——桩件补上同一方法（真件行为另有专项测试）。
      refreshNextRunFor: () => {},
    };
    const router = createJobsRouter(store, scheduler as never);
    const auth = { username: 'boss', workspaceKey: 'boss', profileDir: 'boss' };
    const body = { name: '每日早报', schedule: '0 8 * * *', prompt: '汇总昨天要点' };

    const r1 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/'), { body: { ...body } }, r1);
    assert.strictEqual((r1.body as { existing?: boolean }).existing, undefined, '第一次是真新建');
    const r2 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/'), { body: { ...body } }, r2);
    const b2 = r2.body as { existing?: boolean; message?: string };
    assert.strictEqual(b2.existing, true);
    assert.ok(String(b2.message).includes('已有同样任务'), '回执要如实说「已有」');
    assert.ok(String(b2.message).includes('仍要再建一条'), '必须给出强制新建的路径（能力一分不减）');
    assert.strictEqual(store.list('boss').length, 1, '任务数 +0');
    const r3 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/'), { body: { ...body, force: true } }, r3);
    assert.strictEqual(store.list('boss').length, 2, 'force 照建不误');

    // 立即运行：默认异步（1 次调用带 background:true），?wait=1 保留同步老行为
    const id = store.list('boss')[0].id;
    const r4 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/:id/run'), { params: { id }, query: {} }, r4);
    assert.strictEqual(calls[0].background, true, '默认异步：先回 attemptId、执行放后台');
    assert.strictEqual((r4.body as { attemptId?: string }).attemptId, 'att_bg');
    const r5 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/:id/run'), { params: { id }, query: { wait: '1' } }, r5);
    assert.strictEqual(calls[1].background, false, '?wait=1 → 同步等结果（老脚本无损沿用）');
    assert.strictEqual((r5.body as { summary?: string }).summary, '同步跑完了');

    // 归档路由
    store.recordRun('boss', id, { at: Date.now(), status: 'ok', summary: '跑过一次' });
    const rDel = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'delete', '/:id'), { params: { id } }, rDel);
    const rArc = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'get', '/archive'), {}, rArc);
    const arc = (rArc.body as { jobs: Array<{ id: string; history: unknown[] }> }).jobs;
    assert.strictEqual(arc.length, 1);
    assert.strictEqual(arc[0].history.length, 1, '删掉的任务连历史一起查得到');
    const rPurge = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'delete', '/archive/:id'), { params: { id } }, rPurge);
    assert.deepEqual(rPurge.body, { ok: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 路由顺序闸：'/archive' 必须先于 '/:id' 注册，否则被 :id 吞掉、报一句「任务不存在」排查半天。
  const routesSrc = fs.readFileSync(new URL('../src/jobs/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(routesSrc.indexOf("r.get('/archive'") >= 0 && routesSrc.indexOf("r.get('/archive'") < routesSrc.indexOf("r.get('/:id'"), "GET '/archive' 必须注册在 '/:id' 之前");
  assert.ok(routesSrc.indexOf("r.delete('/archive/:id'") < routesSrc.indexOf("r.delete('/:id'"), "DELETE '/archive/:id' 同样必须先于 '/:id'");
  assert.ok(routesSrc.includes("=== '1'") && routesSrc.includes('background: !wait'), '异步/同步双形态必须都在（?wait=1 是老调用方的无损迁移路）');
});

test('T142 接线门禁·登记回执三条路都说真话：网页对话 / 外部通道 / 引擎回执都要说得出「已有同样任务」', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const store = read('../src/jobs/store.ts');
  assert.ok(store.includes('已有同样任务'), 'duplicateJobNotice＝三条路共用的那一句话（同一逻辑只留一处）');
  assert.ok(store.includes('没有重复登记'));
  const chatJobs = read('../src/chat/jobs.ts');
  assert.ok(chatJobs.includes('createDeduped') && chatJobs.includes('duplicateJobNotice'), '网页对话建任务要走查重并当场说实情');
  const gw = read('../src/channels/gateway-reply.ts');
  assert.ok(gw.includes('createDeduped') && gw.includes('duplicateJobNotice'), '外部通道建任务同样要说实情（微信里看到的必须是真的）');
  assert.ok(gw.includes('scheduled_tasks: s.jobs?.briefFor('), '通道也要把已有任务简表下发给引擎');
  const chatRoutes = read('../src/chat/routes.ts');
  assert.ok(chatRoutes.includes('scheduled_tasks: jobsStore?.briefFor('), '网页对话要把已有任务简表下发给引擎，回执才说得出真话');
  const tools = readEngineToolsSrc(); // 2026-09-22：tool_create_scheduled_task 拆进 sidetools.py，回执这句随它搬家——按整族合并读
  assert.ok(tools.includes('已有同样任务「'), '引擎回执本身要能说「已有同样任务」，而不是一律谎称已登记');
  assert.ok(tools.includes('登记前先看回执里的已有任务'), '工具描述要教会模型别把同一件事登记成三条');
  const boot = read('../src/server/bootstrap.ts');
  assert.ok(boot.includes('deliverJobFailure(resolveJobOutputRouting(job, wk, true)'), '过期回投必须真接上（不接＝迟到未跑就静默过去了）');
});

test('作业落盘批写行为（升级方案 4.2 核验属实·收口）：delta 攒批不落盘→到点批量落盘；done 立刻把前面积压一起冲刷；清理后绝不补写', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-persistbatch-'));
  const prevData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  try {
    const mgr = new ChatJobManager(new MemoryStore(tmp));
    const file = path.join(tmp, 'chat-jobs', 'job-batch.ndjson');
    const drv = mgr as unknown as {
      persistAppend(j: { id: string }, l: string): void;
      persistRemove(id: string): void;
      persistFlush(f?: string): void;
      persistInit(job: { id: string }): void;
    };
    const job = { id: 'job-batch', username: 'u', workspaceKey: 'u', convId: 'c', profileDir: 'p', model: 'm' };
    drv.persistInit(job);

    // ① delta 先进批次——不逐条同步开关文件（热路径不再被磁盘拖住）
    drv.persistAppend(job, JSON.stringify({ type: 'delta', text: '甲段' }));
    const immediate = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    assert.ok(!immediate.includes('甲段'), 'delta 应先进批次，不逐条同步落盘');

    // ② 批次到点（100ms）一次性落盘——内容一条不丢
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(fs.readFileSync(file, 'utf8').includes('甲段'), '批次到点应真落盘（重启可见的内容不丢）');

    // ③ done 收尾事件立刻冲刷——连同它前面还攒着的 delta 一起落盘（不等下一个 100ms）
    drv.persistAppend(job, JSON.stringify({ type: 'delta', text: '乙段' }));
    drv.persistAppend(job, JSON.stringify({ type: 'done' }));
    const afterDone = fs.readFileSync(file, 'utf8');
    assert.ok(afterDone.includes('乙段') && afterDone.includes('"done"'), 'done 必须把前面积压立刻一起冲刷（恢复口径与逐条写一致）');

    // ④ 作业清理：先把待写批冲完再删，文件删了绝不又被补写出来
    drv.persistAppend(job, JSON.stringify({ type: 'delta', text: '丙段' }));
    drv.persistRemove('job-batch');
    assert.ok(!fs.existsSync(file), '清理后盘上记录应删除');
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(!fs.existsSync(file), '清理后绝不补写（成功批次已先落盘并出队）');
  } finally {
    if (prevData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('公平并发闸·名额够时当场放行、占满才进队列（日常单人零额外开销、行为同改造前）', async () => {
  const gate = new FairGate(2);
  const a = gate.acquire('u');
  const b = gate.acquire('u');
  assert.equal(a.admittedImmediately, true, '第 1 个：名额够，当场放行');
  assert.equal(b.admittedImmediately, true, '第 2 个：名额够，当场放行');
  await a.granted;
  await b.granted;
  assert.equal(gate.activeCount, 2, '两个名额都在用');
  const c = gate.acquire('u');
  assert.equal(c.admittedImmediately, false, '第 3 个：占满了，进队列等待（不当场放行）');
  assert.equal(gate.waitingCount, 1, '一个在排队');
});

// —— 「协同旁观·让普通用户实时看到 AI 干活过程」selectWatchableJobs 收拢成独立小件并真跑钉死（补真跑校验·用户 2026-07-05）——
//   管理员代登某普通用户 / 定时任务到点，都是以「该普通用户」身份在后台跑作业；这个用户自己的网页端隔几秒问一下后台
//   「我名下这几条对话有没有 AI 在跑」，一发现有就自动接上那一路、把实时过程（正文/工具轨迹/图文…）原样播到眼前。
//   selectWatchableJobs 就是「挑哪几路该接」。三条隐形约定极易被「顺手优化」改坏：
//   ①只接还在跑的(done 略过·接了只空转) ②绝不碰本端已在驱动/已接上的对话(busy·防两端争同一条消息、覆盖本端自己那轮)
//   ③尊重用户已停止(停过的别又接回去卡在「继续生成中」)；另：一条对话只接一路。改坏任一条＝当场红灯。
test('协同旁观 selectWatchableJobs：只接在跑·跳过 busy/stopped·一对话一路·入参不动（补真跑校验）', async () => {
  const { selectWatchableJobs } = await import('../../frontend/src/utils/coopWatch.js');

  // ① 空/未定义 → 空数组
  assert.deepEqual(selectWatchableJobs(undefined, [], []), [], '未定义 → []');
  assert.deepEqual(selectWatchableJobs([], [], []), [], '空列表 → []');

  // ② ★只接还在跑的：done 的略过（结果走正常对话同步/到点收件箱补齐即可，接了只空转）
  const onlyLive = selectWatchableJobs(
    [
      { jobId: 'j1', convId: 'c1', done: true },
      { jobId: 'j2', convId: 'c2', done: false },
    ],
    [],
    [],
  );
  assert.deepEqual(onlyLive.map((j) => j.jobId), ['j2'], 'done 的不接、在跑的接');

  // ③ ★绝不碰本端已在驱动/已接上的对话（busy）：防两端争同一条消息、覆盖本端自己刚发那轮
  const skipBusy = selectWatchableJobs(
    [
      { jobId: 'j1', convId: 'c1', done: false },
      { jobId: 'j2', convId: 'c2', done: false },
    ],
    ['c1'],
    [],
  );
  assert.deepEqual(skipBusy.map((j) => j.convId), ['c2'], 'busy 的对话跳过、只接没在忙的');

  // ④ ★尊重用户已停止：停过的对话不再自动接回去（别又卡在「继续生成中」）
  const skipStopped = selectWatchableJobs([{ jobId: 'j1', convId: 'c1', done: false }], [], ['c1']);
  assert.deepEqual(skipStopped, [], '停过的对话不接');

  // ⑤ 一条对话只接一路：同对话多个在跑作业只取第一路（防同条对话多路实时流互相打架乱跳）
  const onePer = selectWatchableJobs(
    [
      { jobId: 'j1', convId: 'c1', done: false },
      { jobId: 'j2', convId: 'c1', done: false },
    ],
    [],
    [],
  );
  assert.deepEqual(onePer.map((j) => j.jobId), ['j1'], '同对话只接第一路');

  // ⑥ busy/stopped 传 Set 或数组都认（视图侧 stoppedConvs 是 Set、busy 是现攒的 Set）
  const withSet = selectWatchableJobs(
    [
      { jobId: 'j1', convId: 'c1', done: false },
      { jobId: 'j2', convId: 'c2', done: false },
    ],
    new Set(['c1']),
    new Set<string>(),
  );
  assert.deepEqual(withSet.map((j) => j.convId), ['c2'], 'busy 传 Set 也生效');

  // ⑦ 脏数据（缺 jobId/convId）跳过，绝不据它去接
  const dirty = selectWatchableJobs(
    [
      { jobId: '', convId: 'c1', done: false },
      { jobId: 'j2', convId: '', done: false },
      { jobId: 'j3', convId: 'c3', done: false },
    ],
    [],
    [],
  );
  assert.deepEqual(dirty.map((j) => j.jobId), ['j3'], '缺 id 的脏项跳过');

  // ⑧ ★入参不动：返回全新数组，running 原样不改
  const running = [{ jobId: 'j1', convId: 'c1', done: false }];
  const out = selectWatchableJobs(running, [], []);
  assert.equal(running.length, 1, 'running 入参原样不动');
  assert.notEqual(out, running, '返回的是全新数组');
});

// —— ChatHome.vue 必须真把 selectWatchableJobs 接进「隔几秒自动接上后台在跑作业」的旁观回路、并挂/撤定时器（源码接线校验）——
//   否则纯逻辑写得再对、视图不调它也白搭；这条钉死「协同旁观」在视图里真的接上了、且随页面卸载撤掉定时器不泄漏。
test('协同旁观接线：ChatHome 用 selectWatchableJobs 定时旁观后台作业、卸载时撤定时器（源码接线校验）', () => {
  const home = fs
    .readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(
    /import \{[^}]*\bselectWatchableJobs\b[^}]*\} from '\.\.\/utils\/coopWatch'/.test(home),
    'ChatHome 必须从 utils/coopWatch 引入 selectWatchableJobs（纯逻辑收口一处·别在视图另写一套挑选；同一行可并入 selectScheduledPreviews 等）',
  );
  assert.ok(/selectWatchableJobs\(/.test(home), 'ChatHome 必须真调用 selectWatchableJobs 挑出该接的作业');
  assert.ok(/coopWatchTimer\s*=\s*setInterval/.test(home), 'ChatHome 必须挂一个定时器周期性旁观后台作业');
  assert.ok(/clearInterval\(coopWatchTimer\)/.test(home), 'ChatHome 卸载时必须撤掉旁观定时器（绝不泄漏）');
});

// —— 定时任务实时旁观「镜像作业」registerMirror 真跑钉死（用户 2026-07-05「定时任务也一样看到 AI 干活过程」）——
//   定时任务到点在后台跑引擎（executor 自己 spawn），把引擎每条**原始事件行**喂进镜像 → 镜像只把**给人看的展示事件**
//   （正文/工具轨迹/状态）转发给订阅者，让用户自己的网页端像看直播一样旁观。三条安全/零回归红线极易被顺手改坏，钉死：
//   ①只转白名单展示事件（image/video/file/**confirm 危险确认卡**/error/纯服务端事件一律丢——产物走权威投递、确认卡绝不直播）；
//   ②默认 listForUser 只给 chat（老前端零回归），明确要 scheduled 才给定时任务镜像；③归属隔离＋收尾即瞬态（end 后不再收事件）。
test('实时旁观镜像 registerMirror：只直播白名单展示事件·藏在 scheduled·归属隔离·收尾瞬态（真跑）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mirror-'));
  try {
    withTestEnv({ OWLAGENT_APP_DATA: tmp }, () => {
      const mgr = new ChatJobManager(new MemoryStore(tmp));
      const L = (o: unknown) => JSON.stringify(o);
      const mirror = mgr.registerMirror({ username: '用户', workspaceKey: '用户', convId: 'conv-A' });

      // ① 默认列表（老前端口径）绝不含定时任务镜像；明确要 scheduled 才给、且带 kind + 挂在发起对话上
      assert.equal(mgr.listForUser('用户').some((j) => j.jobId === mirror.id), false, '默认 listForUser 只给 chat、绝不把定时任务镜像塞给老前端（零回归）');
      const sched = mgr.listForUser('用户', undefined, ['scheduled']);
      const hit = sched.find((j) => j.jobId === mirror.id);
      assert.ok(hit, '明确要 scheduled 时必须列出镜像作业');
      assert.equal(hit!.kind, 'scheduled', '镜像作业种类必须是 scheduled');
      assert.equal(hit!.convId, 'conv-A', '镜像挂在发起对话上（用户正开着那条才看得见）');
      // 归属隔离 + convId 过滤仍生效
      assert.equal(mgr.listForUser('李四', undefined, ['scheduled']).some((j) => j.jobId === mirror.id), false, '别人绝不能看到我的镜像作业（归属隔离）');
      assert.equal(mgr.listForUser('用户', ['conv-Z'], ['scheduled']).length, 0, 'convId 过滤：不匹配的对话不返回');

      // ② 晚订阅也能补看已缓冲的展示事件：先喂一条白名单 + 一条该丢的，再订阅
      mirror.feed(L({ type: 'delta', text: '正在检索…' }));
      mirror.feed(L({ type: 'image', images: [{ b64: 'AAAA' }] })); // 该丢（产物走权威投递）
      const got: string[] = [];
      const unsub = mgr.subscribe(mirror.id, '用户', (l) => got.push(l));
      assert.notEqual(unsub, null, '本人必须能订阅自己的镜像作业');
      assert.equal(mgr.subscribe(mirror.id, '李四', () => {}), null, '别人订阅镜像必须返回 null（归属隔离）');

      // 白名单：转发；黑名单：一律丢（含 confirm 危险确认卡、产物字节、错误、纯服务端事件、脏行）
      mirror.feed(L({ type: 'status', text: '检索中' }));
      mirror.feed(L({ type: 'tool', name: 'web_search', args: {} }));
      mirror.feed(L({ type: 'tool_result', name: 'web_search', summary: '找到 3 条' }));
      mirror.feed(L({ type: 'text', text: '补充说明' }));
      mirror.feed(L({ type: 'video', video: { b64: 'BBBB' } }));
      mirror.feed(L({ type: 'file', name: '方案.docx', b64: 'CCCC' }));
      mirror.feed(L({ type: 'confirm', command: 'rm -rf /', title: '危险' }));
      mirror.feed(L({ type: 'error', error: '炸了' }));
      mirror.feed(L({ type: 'memory', extra: {} }));
      mirror.feed(L({ type: 'skills', applied: [] }));
      mirror.feed(L({ type: 'sources', items: [] }));
      mirror.feed('这不是 JSON');
      mirror.feed('');

      mirror.end(); // 收尾统一补 end
      mirror.feed(L({ type: 'delta', text: '收尾后不该再进来' })); // done 后一律忽略

      const types = got.map((l) => { try { return (JSON.parse(l) as { type?: string }).type; } catch { return '?'; } });
      assert.deepEqual(
        types,
        ['delta', 'status', 'tool', 'tool_result', 'text', 'end'],
        '镜像只转发展示事件(delta/status/tool/tool_result/text)+统一收尾 end；image/video/file/confirm/error/memory/skills/sources/脏行/收尾后事件一律丢',
      );
      const joined = got.join('\n');
      assert.doesNotMatch(joined, /rm -rf/, '危险确认(confirm)绝不能直播给旁观者（安全红线：那是危险动作确认卡、不是给人看的过程）');
      assert.doesNotMatch(joined, /AAAA|BBBB|CCCC/, '产物字节(图片/视频/文件)绝不随镜像直播（产物走权威投递落会话库）');
      assert.doesNotMatch(joined, /炸了/, '错误事件不混进旁观流（收尾统一用 end）');

      // ③ 收尾即瞬态：作业置完成（done:true），5 分钟 TTL 内仍可被 scheduled 列出，但已不再接受新事件
      const after = mgr.listForUser('用户', undefined, ['scheduled']).find((j) => j.jobId === mirror.id);
      assert.ok(after && after.done === true, 'end 后镜像作业置完成（done:true）');
      unsub!();
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// —— 实时旁观镜像·源码接线门禁：钉死「只对回投既有对话注册镜像·onLine 真直播·feedMirror 只转白名单不碰 handleLine·
//    emit/finish 对 external 免落盘免记账·bootstrap 一处创建两边共享·/jobs 认 kinds」，谁改坏任一条当场红灯。
test('实时旁观镜像·源码接线门禁：executor/jobs/bootstrap/routes 六条红线齐全', () => {
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const execSrc = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // jobs.ts：镜像三件套 + 白名单恰好五个 + 绝不走 handleLine + external 免落盘免记账 + 默认只 chat
  assert.match(jobsSrc, /registerMirror\(/, 'jobs.ts 必须有 registerMirror（外部驱动的实时旁观镜像入口）');
  const fm = jobsSrc.match(/private feedMirror[\s\S]*?private endMirror/);
  assert.ok(fm, '必须能定位 feedMirror 方法体');
  assert.match(
    fm![0],
    /t === 'delta' \|\| t === 'text' \|\| t === 'tool' \|\| t === 'tool_result' \|\| t === 'status'/,
    'feedMirror 白名单必须恰好是 delta/text/tool/tool_result/status（多一个可能把产物/确认卡/错误直播出去、少一个旁观看不全过程）',
  );
  assert.doesNotMatch(fm![0], /handleLine/, 'feedMirror 绝不能走 handleLine（那会二次写记忆/落文档/建定时任务…重复副作用）——镜像只做显示');
  assert.match(jobsSrc, /if \(!job\.external\) \{[\s\S]*?this\.persistAppend\(job, line\);[\s\S]*?this\.journalAppend\(job, line\);[\s\S]*?\}/, 'emit 必须对 external 镜像跳过落盘与会话日志（纯内存瞬态·绝不在重启后被重放、免与权威投递重复）');
  // T117：用量记账整族搬到 chat/job-usage.ts（含首响三段毫秒），镜像不记账这条口径原样跟着走。
  const jobUsageSrc = fs.readFileSync(new URL('../src/chat/job-usage.ts', import.meta.url), 'utf8');
  assert.match(jobUsageSrc, /if \(!usage \|\| job\.external\) return;/, 'recordTurnUsage 必须对 external 镜像跳过用量记账（真实执行链已记·绝不重复）');
  assert.match(jobsSrc, /recordTurnUsage\(this\.usage, job\)/, 'finish 必须经共用的 recordTurnUsage 记账（同一逻辑只留一处）');
  assert.match(jobsSrc, /kinds && kinds\.length \? kinds : \['chat'\]/, 'listForUser 缺省必须只返回 chat（老前端零回归）');

  // executor.ts：onLine 直播 + 只对「回投既有对话」注册镜像 + finally 收尾
  assert.match(execSrc, /onLine\?:/, 'runEngineToSummary 必须新增可选 onLine 回调（缺省不回调·逐字节零回归）');
  assert.match(execSrc, /chatJobs && !isChannel && canInApp && !wantNew/, 'executor 必须只在「回投到已存在的发起对话」时注册镜像（发通道/新开对话/无会话库一律不注册）');
  assert.match(execSrc, /registerMirror\(\{[\s\S]*?convId: targetConvId/, 'executor 注册镜像必须挂在回投目标对话 targetConvId 上');
  assert.match(execSrc, /const onLine = steps \? \(line: string\) => \{ steps\?\.feed\(line\); mirror\?\.feed\(line\); \} : mirror\?\.feed;/,
    '记录步骤和不记录步骤两条路径都必须向旁观镜像转发');
  assert.match(execSrc, /const runEngine = deps\.runEngine \?\? runEngineToSummary;/);
  assert.equal(execSrc.match(/await runEngine\(py, engineDir, childEnv, payload, cap, isChannel, onLine\)/g)?.length, 2,
    '首次运行和重试都必须把 onLine 传给实际引擎');
  assert.match(execSrc, /mirror\?\.end\(\)/, 'executor 必须在 finally 收尾镜像（补 end + 清理·绝不把旁观流悬着）');

  // bootstrap.ts：一处创建、两边共享（chatJobManager 至少出现 3 次：创建 + 注入执行器 + 传给对话路由）
  assert.match(bootSrc, /const chatJobManager = new ChatJobManager\(/, 'bootstrap 必须把 ChatJobManager 提升到一处创建');
  assert.match(bootSrc, /chatJobs: chatJobManager/, 'bootstrap 必须把共享的 ChatJobManager 注入定时任务执行器');
  const occ = (bootSrc.match(/chatJobManager/g) || []).length;
  assert.ok(occ >= 3, 'bootstrap 里 chatJobManager 必须≥3 次（创建 + 注入执行器 + 传给对话路由），三处齐全才是「一处创建·两边共享」');

  // routes.ts：优先用注入的作业管理器（缺省才自建·零回归）+ /jobs 认 kinds
  assert.match(routesSrc, /injectedJobs \?\? new ChatJobManager\(/, 'createChatRouter 必须优先用注入的作业管理器（缺省才自建·零回归）');
  assert.match(routesSrc, /req\.query\.kinds/, '/jobs 路由必须解析 kinds 查询参数（前端旁观定时任务时要 scheduled）');
});

// —— 定时任务瞬态旁观「选哪几路预览」selectScheduledPreviews 真跑钉死 + selectWatchableJobs 绝不吞镜像（用户 2026-07-05）——
//   前端一次问清后台在跑作业(kinds=chat,scheduled)后分两路走：普通对话作业走 selectWatchableJobs 重连旁观；
//   定时任务镜像走 selectScheduledPreviews 起**瞬态浮层**（绝不重连、绝不碰会话数组）。两路一旦混淆＝把镜像喂给重连
//   会盖掉这条对话已有的真答案（正是最坑的隐性破坏），故两条纯逻辑各自钉死、互不串。改坏任一条＝当场红灯。
test('定时任务瞬态旁观 selectScheduledPreviews：只挑 scheduled·在跑·去重·一对话一路；selectWatchableJobs 绝不吞镜像（真跑）', async () => {
  const { selectScheduledPreviews, selectWatchableJobs } = await import('../../frontend/src/utils/coopWatch.js');

  // ① 空/未定义 → 空数组
  assert.deepEqual(selectScheduledPreviews(undefined, []), [], '未定义 → []');
  assert.deepEqual(selectScheduledPreviews([], []), [], '空列表 → []');

  // ② ★只挑定时任务镜像(kind==='scheduled')：普通对话作业（chat / 缺省）一律不进瞬态预览这条
  const onlySched = selectScheduledPreviews(
    [
      { jobId: 'j1', convId: 'c1', done: false, kind: 'chat' },
      { jobId: 'j2', convId: 'c2', done: false }, // 缺省＝chat
      { jobId: 'j3', convId: 'c3', done: false, kind: 'scheduled' },
    ],
    [],
  );
  assert.deepEqual(onlySched.map((j) => j.jobId), ['j3'], '只挑 scheduled、chat/缺省都不进预览');

  // ③ ★只旁观还在跑的：done 的镜像略过（结果走权威收件箱补齐，没「过程」可看）
  const onlyLive = selectScheduledPreviews(
    [
      { jobId: 'j1', convId: 'c1', done: true, kind: 'scheduled' },
      { jobId: 'j2', convId: 'c2', done: false, kind: 'scheduled' },
    ],
    [],
  );
  assert.deepEqual(onlyLive.map((j) => j.jobId), ['j2'], 'done 的镜像不预览、在跑的预览');

  // ④ ★已在旁观的这一路不重复接（按 jobId 去重·镜像每次到点是新 id）
  const dedup = selectScheduledPreviews(
    [
      { jobId: 'j1', convId: 'c1', done: false, kind: 'scheduled' },
      { jobId: 'j2', convId: 'c2', done: false, kind: 'scheduled' },
    ],
    ['j1'],
  );
  assert.deepEqual(dedup.map((j) => j.jobId), ['j2'], '已订阅的 jobId 跳过、只接没接过的');
  assert.equal(
    selectScheduledPreviews([{ jobId: 'j1', convId: 'c1', done: false, kind: 'scheduled' }], new Set(['j1'])).length,
    0,
    'watching 传 Set 也生效',
  );

  // ⑤ 同一对话本轮只起一路预览（防同条对话叠多个「AI 正在处理…」浮层）
  const onePer = selectScheduledPreviews(
    [
      { jobId: 'j1', convId: 'c1', done: false, kind: 'scheduled' },
      { jobId: 'j2', convId: 'c1', done: false, kind: 'scheduled' },
    ],
    [],
  );
  assert.deepEqual(onePer.map((j) => j.jobId), ['j1'], '同对话只起第一路预览');

  // ⑥ 脏数据（缺 jobId/convId）跳过；不看 busy/stopped——定时任务是别人在本账号里干活，哪怕这条对话本端正开着/正打字也照样飘一句（瞬态、不碰会话数组），签名只吃 (running, watching) 两参本身就是这层保证。
  const dirty = selectScheduledPreviews(
    [
      { jobId: '', convId: 'c1', done: false, kind: 'scheduled' },
      { jobId: 'j2', convId: '', done: false, kind: 'scheduled' },
      { jobId: 'j3', convId: 'c3', done: false, kind: 'scheduled' },
    ],
    [],
  );
  assert.deepEqual(dirty.map((j) => j.jobId), ['j3'], '缺 id 的脏项跳过');

  // ⑦ ★入参不动：返回全新数组，running 原样不改
  const running = [{ jobId: 'j1', convId: 'c1', done: false, kind: 'scheduled' as const }];
  const out = selectScheduledPreviews(running, []);
  assert.equal(running.length, 1, 'running 入参原样不动');
  assert.notEqual(out, running, '返回的是全新数组');

  // ⑧ ★关键零回归：selectWatchableJobs 绝不把定时任务镜像当普通对话作业接（否则镜像喂给重连会盖掉这条对话的真答案）
  const noSchedInWatch = selectWatchableJobs(
    [
      { jobId: 'j1', convId: 'c1', done: false, kind: 'scheduled' },
      { jobId: 'j2', convId: 'c2', done: false, kind: 'chat' },
    ],
    [],
    [],
  );
  assert.deepEqual(noSchedInWatch.map((j) => j.jobId), ['j2'], 'selectWatchableJobs 只接 chat、绝不吞 scheduled 镜像（防重连盖真答案）');
});

// —— 定时任务瞬态旁观·前端接线门禁：ChatHome/api 必须真把「另起瞬态浮层·绝不重连·干完撤下」这套接上（源码接线校验）——
//   纯逻辑写得再对、视图不照它接线也白搭；这条钉死几处极易被顺手改回的红线：①一次问清两类作业(kinds=chat,scheduled)
//   ②镜像走 selectScheduledPreviews 起瞬态预览、绝不进 reconnectJob ③预览只攒内存不入会话数组 ④权威送达/离开页面时撤订阅。
test('定时任务瞬态旁观·前端接线门禁：ChatHome 另起瞬态浮层·绝不重连·干完撤下（源码接线校验）', () => {
  // 拆分后单读各自的生产文件，避免从注释或另一条流的实现里误取断言。
  const rd = (p: string) => fs.readFileSync(new URL('../../frontend/src/' + p, import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/<!--[\s\S]*?-->/g, '');
  const home = rd('views/ChatHome.vue');
  const chatApi = rd('api/chat.ts');
  const sched = rd('utils/chatSched.ts');
  const deliveries = rd('utils/chatDeliveries.ts');
  const tasks = rd('components/chat/DockTasks.vue');

  assert.match(chatApi, /interface JobInfo\s*\{[^}]*kind\?: 'chat' \| 'scheduled'/, 'JobInfo 必须区分普通对话与定时任务镜像');
  assert.match(chatApi, /function listJobs\([\s\S]*?fetch\([^\n]*\/api\/chat\/jobs\?convIds=[^\n]*&kinds=chat,scheduled/, '轮询一次问清两类作业');
  assert.match(home, /import \{ selectWatchableJobs, selectScheduledPreviews \} from '\.\.\/utils\/coopWatch'/);
  assert.match(home, /import \{ createSchedPreview \} from '\.\.\/utils\/chatSched'/);
  assert.match(home, /\{\s*currentScheduledPreview,[^}]*\battachScheduledPreview,\s*scheduledPreviews,\s*scheduledWatching\s*\} = createSchedPreview\(\{\s*currentId,\s*messages,/, '主视图接入同一套预览状态及订阅');
  assert.match(home, /for \(const (\w+) of selectScheduledPreviews\(running, scheduledWatching\)\) void attachScheduledPreview\(\1\)/, '镜像只起独立旁观订阅');
  assert.match(home, /for \(const (\w+) of running\) \{\s*if \(\1\.kind === 'scheduled'\) continue;\s*const group = byConversation\.get\(\1\.convId\)/, '刷新重连必须跳过定时任务，防止覆盖真答案');

  // 只读旁观。messages 只供共用秒表读取等待状态，不得插入占位、重连或保存。
  assert.match(sched, /messages\.value\.some\(/);
  assert.equal(sched.match(/\bmessages\.value\b/g)?.length, 1, '会话数组只允许秒表读取');
  assert.doesNotMatch(sched, /\b(?:reconnectJob|persistConv|saveConversations|sendChat|watchAttach)\b|messages\.value\.push/, '镜像不得写历史、发起生成或转入普通重连');
  assert.match(sched, /async function attachScheduledPreview\([^)]*\)[^{]*\{\s*if \(disposed \|\| scheduledWatching\.has\(job\.jobId\)\) return;\s*scheduledWatching\.add\(job\.jobId\)/, '离开页面或已订阅时不再开流');
  assert.match(sched, /const aborter = new AbortController\(\);\s*scheduledAborters\.set\(job\.jobId, aborter\)/, '各作业独立中止器');
  assert.equal(sched.match(/\bsubscribeJob\s*\(/g)?.length, 1, '镜像只有一条订阅路径');
  assert.match(sched, /try\s*\{\s*await subscribeJob\(job\.jobId, handlers, \{ signal: aborter\.signal \}\);\s*\} finally \{\s*cleanup\(\);/, '独立订阅只读原作业，异常退流也收尾');
  assert.match(sched, /onError:\s*\w+ => \{\s*view\.status = \w+;\s*\},\s*onDone: \(\) => cleanup\(\)/, '报错帧不是流终点，不得提前释放去重标记');
  assert.match(sched, /scheduledWatching\.delete\(job\.jobId\);\s*scheduledAborters\.delete\(job\.jobId\);\s*if \(scheduledPreviews\[job\.convId\]\?\.jobId === job\.jobId\) delete scheduledPreviews\[job\.convId\]/, '清理本作业，旧流结束绝不能误删同对话的新预览');
  assert.match(sched, /onBeforeUnmount\(\(\) => \{\s*disposed = true;\s*if \(statusTicker !== undefined\) clearInterval\(statusTicker\);\s*for \(const (\w+) of scheduledAborters\.values\(\)\) \1\.abort\(\)/, '组件卸载要停表并真正中止全部订阅');

  // 正文与工具直接响应流事件，消息流和工作台读取同一份当前对话预览。
  assert.match(sched, /const view: SchedPreview = reactive\(\{[\s\S]*?stripHarnessTags\(stripThink\(rawText\.value\)\)[\s\S]*?scheduledPreviews\[job\.convId\] = view;/);
  assert.match(sched, /if \(disposed \|\| scheduledPreviews\[job\.convId\] !== view\) return;\s*rawText\.value \+= chunk;/, '卸载和被替换的预览不能继续刷新');
  assert.match(sched, /currentScheduledPreview = computed\(\(\) => scheduledPreviews\[currentId\.value\] \|\| null\)/);
  assert.match(home, /provide\(CHAT_THREAD_CTX, \{[^}]*\bcurrentScheduledPreview\b/);
  assert.match(tasks, /const thread = inject\(CHAT_THREAD_CTX, null\)[\s\S]*?currentId\.value \? thread\?\.currentScheduledPreview\.value : null/);
  assert.match(tasks, /\{\{\s*scheduled\.text\s*\}\}[\s\S]*?in scheduled\.tools\.slice\(/, '右栏显示同一预览的正文与工具');
  assert.doesNotMatch(tasks, /\b(?:subscribeJob|reconnectJob|attachScheduledPreview|listJobs)\s*\(/, '工作台绝不另起请求');

  assert.match(home, /createDeliveries\(\{[^}]*\bscheduledPreviews\b/, '收件箱与旁观共享同一份内存预览');
  assert.match(deliveries, /if \(\(d\.kind == null \|\| d\.kind === 'scheduled'\) && d\.jobId && scheduledPreviews\[d\.convId\]\?\.jobId === d\.jobId\) \{\s*delete scheduledPreviews\[d\.convId\];/, '只提前撤下同一对话明确关联的定时预览，来源任务和镜像编号不同则由原订阅收尾');
  assert.equal(deliveries.match(/delete\s+scheduledPreviews\b/g)?.length, 1, '禁止另一路按对话号无条件撤下预览');
});

test('模块A·播种⑥：版本升级增量补发（新角色/新条目补齐，老用户选择被保留）', () => {
  const seedDirV1 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx1-'));
  const seedDirV2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedfx2-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-seedapp-'));
  buildSeedFixture(seedDirV1, 1, FX_V1);
  // V2：给专家一加一条记忆 + 新增专家二（首席保持不变）
  const FX_V2: FxRole[] = [
    FX_V1[0],
    {
      ...FX_V1[1],
      memory: [...(FX_V1[1].memory || []), { seedId: 'mem:e1:1', kind: 'fact', text: '专家一记忆乙·v2新增' }],
    },
    {
      seedId: 'persona:e2',
      id: 'e2',
      name: '测试专家二',
      prompt: '专家二人设',
      memory: [{ seedId: 'mem:e2:0', kind: 'fact', text: '专家二记忆甲' }],
    },
  ];
  buildSeedFixture(seedDirV2, 2, FX_V2);
  // 先播 V1
  withSeedDir(seedDirV1, () => seedForAccount(appRoot, 'admin', mkSeedStores(appRoot)));
  // 老用户：主动选中专家一
  const sPre = mkSeedStores(appRoot);
  const e1id = sPre.personas.list('admin').personas.find((p) => p.name === '测试专家一')!.id;
  sPre.personas.setActive('admin', e1id);
  // 升级到 V2 再播
  const sum = withSeedDir(seedDirV2, () => {
    const s = mkSeedStores(appRoot);
    return seedForAccount(appRoot, 'admin', s);
  });
  assert.equal(sum.personasCreated, 1, '仅新增专家二');
  assert.equal(sum.memoryAdded, 2, '专家一新增1 + 专家二新增1');
  const sPost = mkSeedStores(appRoot);
  // 老用户的选择被保留（绝不被升级拨回默认）
  assert.equal(sPost.personas.list('admin').activeId, e1id, '老用户已选角色在升级后保留');
  // 专家二已补齐
  assert.ok(
    sPost.personas.list('admin').personas.some((p) => p.name === '测试专家二'),
    '版本升级应补出新角色 专家二',
  );
  const e1ws = expertWs(sPost.personas, 'admin', '测试专家一');
  assert.equal(sPost.memory.list(e1ws).facts.length, 2, '专家一记忆增量补到2条');
  const e2ws = expertWs(sPost.personas, 'admin', '测试专家二');
  assert.equal(sPost.memory.list(e2ws).facts.length, 1, '专家二记忆补齐');
});

test('模块A·播种⑨：首席「专属」知识库落进首席工作区(=用户名) + 版本升级增量补发不重复（复刻 v2→v3）', () => {
  const seedDirV1 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-chiefkb1-'));
  const seedDirV2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-chiefkb2-'));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-chiefkbapp-'));
  buildSeedFixture(seedDirV1, 1, FX_CHIEF_KB_V1);
  // V2：首席再加 2 条专属知识（专家不变）——复刻真机首席 kb 2→4
  const FX_CHIEF_KB_V2: FxRole[] = [
    {
      ...FX_CHIEF_KB_V1[0],
      knowledge: [
        ...(FX_CHIEF_KB_V1[0].knowledge || []),
        { seedId: 'kb:chief:2', title: '七专家职责与调度图谱', content: '谁牵头·怎么串流水线' },
        { seedId: 'kb:chief:3', title: '成品交付与人工把关铁律', content: '对成品负责' },
      ],
    },
    FX_CHIEF_KB_V1[1],
  ];
  buildSeedFixture(seedDirV2, 2, FX_CHIEF_KB_V2);

  // 首播 V1：首席 2 条专属知识落「用户名」工作区（不是 r:chief），首席知识库面板非空
  const sumV1 = withSeedDir(seedDirV1, () => seedForAccount(appRoot, 'admin', mkSeedStores(appRoot)));
  assert.equal(sumV1.knowledgeAdded, 3, '首席2 + 专家一1 = 3 条知识');
  const sV1 = mkSeedStores(appRoot);
  assert.equal(sV1.knowledge.list('admin').entries.length, 2, '首席专属知识落进首席工作区(=用户名)，面板不再为空');
  const titlesV1 = sV1.knowledge.list('admin').entries.map((e) => e.title);
  assert.ok(titlesV1.includes('品牌核心定义') && titlesV1.includes('猫头鹰人格手册'), '首席专属知识标题正确');

  // 同版本再播：幂等，首席知识不翻倍
  const sumIdem = withSeedDir(seedDirV1, () => seedForAccount(appRoot, 'admin', mkSeedStores(appRoot)));
  assert.equal(sumIdem.seeded, false, '同版本再播零新增');
  assert.equal(mkSeedStores(appRoot).knowledge.list('admin').entries.length, 2, '首席知识不翻倍');

  // 升级 V2：老账户首席知识库由 2→4，只补新增的 2 条、绝不重复（正是真机 v2→v3 的行为）
  const sumV2 = withSeedDir(seedDirV2, () => seedForAccount(appRoot, 'admin', mkSeedStores(appRoot)));
  assert.equal(sumV2.knowledgeAdded, 2, '升级只补首席新增的2条专属知识');
  const sV2 = mkSeedStores(appRoot);
  assert.equal(sV2.knowledge.list('admin').entries.length, 4, '首席专属知识增量补发到4条');
  const titlesV2 = sV2.knowledge.list('admin').entries.map((e) => e.title);
  assert.ok(
    titlesV2.includes('七专家职责与调度图谱') && titlesV2.includes('成品交付与人工把关铁律'),
    '新增的两条专属知识已补齐',
  );
  // 专家知识不受影响（仍 1 条，落各自 r: 工作区）
  assert.equal(
    sV2.knowledge.list(expertWs(sV2.personas, 'admin', '测试专家一')).entries.length,
    1,
    '专家知识不受首席升级影响',
  );
});

// ============ 定时任务产出直达对话（用户 2026-07-02 真机坑：「刚刚定时任务并没有发到当前对话窗口」）============
// 真机现象＝任务运行记录里出现「未发到当前对话窗口」——把「当前对话窗口」错当成外部通道投递了。
// 根因红线：产出去向路由必须把「当前对话窗口」判成**应用内回投**（回发起的那条对话），绝不能落进外部通道分支。
// 下面两组门禁把「路由判定」与「投递动作」各钉死一处，防这条真机坑再回潮。
test('定时任务产出直达对话·resolveJobOutputRouting：「当前对话窗口」绝不当通道、回投发起对话；空/自由词同款；「新建对话窗口」开新对话；四大通道才算通道', () => {
  // ① 「当前对话窗口」＋有发起对话 → 回投那条，绝不是通道
  const r1 = resolveJobOutputRouting(
    { output: '当前对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK', originProfileDir: 'role1' },
    'alice',
    true,
  );
  assert.equal(r1.isChannel, false, '「当前对话窗口」绝不能被判成外部通道');
  assert.equal(r1.wantNew, false, '有发起对话就回投、不新开');
  assert.equal(r1.targetConvId, 'conv-A', '回投到发起的那条对话');
  assert.equal(r1.canInApp, true);
  assert.equal(r1.wk, 'wsK');
  assert.equal(r1.profileDir, 'role1');

  // ② 空产出去向（老任务）＝按「回投发起对话」同款语义，绝不当通道
  const r2 = resolveJobOutputRouting({ output: '', originConvId: 'conv-B', originWorkspaceKey: 'wsK' }, 'alice', true);
  assert.equal(r2.isChannel, false);
  assert.equal(r2.wantNew, false);
  assert.equal(r2.targetConvId, 'conv-B');

  // ③ 自由词（模型乱填）也不当通道、也回投（只有明确「新建对话窗口」或没有发起对话才新开）
  const r3 = resolveJobOutputRouting({ output: '随便什么词', originConvId: 'conv-C', originWorkspaceKey: 'wsK' }, 'alice', true);
  assert.equal(r3.isChannel, false);
  assert.equal(r3.targetConvId, 'conv-C');

  // ④ 「新建对话窗口」→ 开新对话（targetConvId 是新 id，绝不等于发起对话）
  const r4 = resolveJobOutputRouting(
    { output: '新建对话窗口', originConvId: 'conv-D', originWorkspaceKey: 'wsK' },
    'alice',
    true,
    () => 'NEW-ID',
  );
  assert.equal(r4.isChannel, false);
  assert.equal(r4.wantNew, true);
  assert.equal(r4.targetConvId, 'NEW-ID');

  // ⑤ 「当前对话窗口」但压根没有发起对话（面板手建又选了它）→ 回落新开，绝不炸、也绝不当通道
  const r5 = resolveJobOutputRouting({ output: '当前对话窗口', originConvId: '', originWorkspaceKey: 'wsK' }, 'alice', true, () => 'NEW-2');
  assert.equal(r5.isChannel, false);
  assert.equal(r5.wantNew, true);
  assert.equal(r5.targetConvId, 'NEW-2');

  // ⑥ 四大外部通道才算通道
  for (const ch of EXTERNAL_CHANNELS) {
    const rc = resolveJobOutputRouting({ output: ch, originConvId: 'conv-X', originWorkspaceKey: 'wsK' }, 'alice', true);
    assert.equal(rc.isChannel, true, `${ch} 应判为外部通道`);
  }
  assert.deepEqual(EXTERNAL_CHANNELS, ['个人微信', '企业微信', '钉钉', '飞书'], '通道名单固定四家');

  // ⑦ 没有会话库（未接对话回投）→ canInApp=false（退回仅面板留存）
  const r7 = resolveJobOutputRouting({ output: '当前对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', false);
  assert.equal(r7.canInApp, false, '没接会话库时不具备回投条件');
});

test('定时任务计划回填·effectiveJobCron：编辑「工作日/周末/每N小时」等可视化选择器表达不了的 AI 计划、用户没动选择器时，预览与保存都照原计划——不再把预览错显成"每天08:00"、也不悄悄把工作日约束丢掉', async () => {
  const { effectiveJobCron } = await import('../../frontend/src/utils/jobSchedule.js');

  // ① 编辑一条选择器表达不了的 AI 计划（每个工作日 09:00 / 周末 / 每 2 小时）、用户没动时间选择器
  //    → 必须照原 cron，绝不退成 buildCron() 回填出来的"每天 08:00"（parseCron 认不出这些表达式会回退默认值）。
  assert.equal(
    effectiveJobCron({ editing: true, schedTouched: false, origSchedule: '0 9 * * 1-5', builtCron: '0 8 * * *' }),
    '0 9 * * 1-5',
    '未改动的编辑必须保留原计划（工作日），不能被选择器回退值覆盖',
  );
  assert.equal(effectiveJobCron({ editing: true, schedTouched: false, origSchedule: '0 8 * * 0,6', builtCron: '0 8 * * *' }), '0 8 * * 0,6', '周末计划未改动应原样保留');
  assert.equal(effectiveJobCron({ editing: true, schedTouched: false, origSchedule: '0 */2 * * *', builtCron: '0 8 * * *' }), '0 */2 * * *', '每 2 小时计划未改动应原样保留');

  // ② 用户动了时间选择器 → 尊重用户改动、用选择器新生成的 cron。
  assert.equal(effectiveJobCron({ editing: true, schedTouched: true, origSchedule: '0 9 * * 1-5', builtCron: '30 10 * * *' }), '30 10 * * *', '动过选择器就用新计划');
  // ③ 新建（非编辑）→ 永远用选择器生成的 cron。
  assert.equal(effectiveJobCron({ editing: false, schedTouched: false, origSchedule: '', builtCron: '0 8 * * *' }), '0 8 * * *', '新建永远用选择器计划');
  // ④ 编辑但原计划为空（异常）→ 退回选择器生成，绝不产出空计划。
  assert.equal(effectiveJobCron({ editing: true, schedTouched: false, origSchedule: '', builtCron: '15 7 * * *' }), '15 7 * * *', '原计划为空时退回选择器计划、不产出空计划');

  // ⑤ 源码门禁：JobsPanel 预览与保存共用 effectiveJobCron（同一逻辑只留一处），预览不再直接把 buildCron() 结果当计划显示。
  const panel = fs.readFileSync(new URL('../../frontend/src/components/JobsPanel.vue', import.meta.url), 'utf8');
  assert.ok(/from '\.\.\/utils\/jobSchedule'/.test(panel), 'JobsPanel 必须从 utils/jobSchedule 引入 effectiveJobCron（单一真源）');
  assert.ok(/effectiveJobCron\(/.test(panel), 'JobsPanel 必须调用 effectiveJobCron 计算「即将保存的计划」并据此预览');
  assert.ok(!/humanSchedule\(buildCron\(\)\)/.test(panel), '预览不得再直接把 buildCron() 当计划喂给 humanSchedule（编辑表达不了的 AI 计划会被错显成默认值）——须走 effectiveJobCron');
});

test('定时任务计划翻人话·humanSchedule：智能助手把「每年 6 月 15 号」建成 `0 9 15 6 *`（月份位是具体月）时，列表/预览必须显示「每年 6 月 15 号」，绝不错显成「每月 15 号」把一年只跑一次的任务说成月月都跑（后端 cronMatches 认月份·前后端口径必须一致）', async () => {
  const { humanSchedule } = await import('../../frontend/src/utils/jobSchedule.js');

  // ① 病灶正解：月份位是具体数字＝一年只这一个月的那天（后端 cronMatches 会按 month 过滤）→ 必须说「每年 M 月 D 号」。
  assert.equal(humanSchedule('0 9 15 6 *'), '每年 6 月 15 号 09:00', '每年 6 月 15 号：月份位有值必须体现「每年…月」，不能吞掉月份约束');
  assert.equal(humanSchedule('30 8 1 1 *'), '每年 1 月 1 号 08:30', '每年元旦 08:30 同理');
  assert.equal(humanSchedule('0 0 20 11 *'), '每年 11 月 20 号 00:00', '每年双十一后一天午夜同理');

  // ② 正常「每月某号」（月份位＝*）不受影响，仍说「每月 N 号」。
  assert.equal(humanSchedule('0 9 15 * *'), '每月 15 号 09:00', '月份位为 * 才是真「每月」，措辞不变（零回归）');
  assert.equal(humanSchedule('30 8 1 * *'), '每月 1 号 08:30', '每月 1 号 同理');

  // ③ 月份位是「多月清单/范围」这类选择器和这里都表达不周全的 → 宁可原样露出 cron，也绝不错说成「每月」误导。
  assert.equal(humanSchedule('0 9 15 6,12 *'), '0 9 15 6,12 *', '半年两次（6、12 月 15 号）无对应人话，原样显示、不谎称每月');

  // ④ 其余常见情形一并回归钉死（证抽取到 utils 后行为一字不差）。
  assert.equal(humanSchedule(''), '仅手动运行', '空计划＝仅手动运行');
  assert.equal(humanSchedule('0 8 * * *'), '每天 08:00', '每天');
  assert.equal(humanSchedule('0 9 * * 1-5'), '每个工作日 09:00', '工作日');
  assert.equal(humanSchedule('0 8 * * 0,6'), '每周末 08:00', '周末');
  assert.equal(humanSchedule('0 9 * * 1'), '每周一 09:00', '每周一');
  assert.equal(humanSchedule('0 9 1,3,5 * *').startsWith('0 9 1,3,5'), true, 'dom 多值无对应人话，原样显示');
  assert.equal(humanSchedule('*/30 * * * *'), '每 30 分钟', '每 30 分钟');
  assert.equal(humanSchedule('0 */2 * * *'), '每 2 小时', '每 2 小时');
  assert.equal(humanSchedule('0 9 */3 * *'), '每 3 天 09:00', '每 3 天');

  // ⑤ 源码门禁：JobsPanel 走 import 用同一处 humanSchedule（同一逻辑只留一处），不再各自内联一份。
  const panel = fs.readFileSync(new URL('../../frontend/src/components/JobsPanel.vue', import.meta.url), 'utf8');
  assert.ok(/import \{[^}]*humanSchedule[^}]*\} from '\.\.\/utils\/jobSchedule'/.test(panel), 'JobsPanel 必须从 utils/jobSchedule 引入 humanSchedule（单一真源）');
  assert.ok(!/function humanSchedule\(/.test(panel), 'JobsPanel 不得再内联定义 humanSchedule（否则两处各改各的迟早漂移）');
});

test('定时任务产出直达对话·deliverJobResult：回投写进权威会话库＋塞实时收件箱、通道走 deliver、条件不足只留面板——各行其道', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-deliver-'));
  try {
    const conversations = new ConversationStore(appRoot);
    const inbox = new ScheduledInbox(appRoot);
    // 先在会话库里放好发起的那条对话，好核对「回投到原对话」而非新开。
    conversations.appendMessage('wsK', 'conv-A', { role: 'user', content: '五分钟后提醒我吃药', at: 1 }, { createTitle: '吃药' });

    // ① 「当前对话窗口」回投：写进原对话 + 进收件箱(isNew=false) + 注脚「已回到发起的对话窗口」，且绝不调 deliver
    let deliverCalls = 0;
    const deliver = async () => {
      deliverCalls++;
      return { ok: true };
    };
    const routingCurrent = resolveJobOutputRouting({ output: '当前对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', true);
    const note1 = await deliverJobResult(
      routingCurrent,
      { id: 'job1', name: '吃药提醒' },
      { fullText: '该吃药啦' },
      { deliver, conversations, inbox },
      'alice',
    );
    assert.equal(note1, '（结果已回到发起的对话窗口）');
    assert.equal(deliverCalls, 0, '回投对话绝不触碰外部通道');
    const convA = conversations.list('wsK').find((c) => c.id === 'conv-A');
    assert.ok(convA && convA.messages.some((m) => m.role === 'assistant' && m.content.includes('该吃药啦')), '产出已写进发起的那条对话（刷新即在）');
    const box1 = inbox.takeAll('wsK');
    assert.equal(box1.length, 1, '实时收件箱里有这条到点结果（页面开着当场弹）');
    assert.equal(box1[0].convId, 'conv-A');
    assert.equal(box1[0].isNew, false, '回投既有对话 isNew=false');
    assert.ok(box1[0].content.includes('该吃药啦'));

    // ② 「新建对话窗口」：新开一条对话承接 + 收件箱 isNew=true + 注脚「送到新的对话窗口」
    const routingNew = resolveJobOutputRouting({ output: '新建对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', true, () => 'conv-NEW');
    const note2 = await deliverJobResult(routingNew, { id: 'job2', name: '日报' }, { fullText: '今日汇总' }, { deliver, conversations, inbox }, 'alice');
    assert.equal(note2, '（结果已送到新的对话窗口）');
    const box2 = inbox.takeAll('wsK');
    assert.equal(box2.length, 1);
    assert.equal(box2[0].convId, 'conv-NEW');
    assert.equal(box2[0].isNew, true, '新开对话 isNew=true');

    // ③ 外部通道：调 deliver、注脚「已发送到个人微信」，且绝不往会话库写
    let sent = '';
    const deliverWx = async (out: string, _u: string, text: string) => {
      sent = out + '|' + text;
      return { ok: true };
    };
    const routingCh = resolveJobOutputRouting({ output: '个人微信', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', true);
    const before = conversations.list('wsK').length;
    const note3 = await deliverJobResult(routingCh, { id: 'job3', name: '播报' }, { fullText: '外发内容' }, { deliver: deliverWx, conversations, inbox }, 'alice');
    assert.equal(note3, '（已发送到个人微信）');
    assert.equal(sent, '个人微信|外发内容');
    assert.equal(conversations.list('wsK').length, before, '发通道时绝不新增会话');
    assert.equal(inbox.takeAll('wsK').length, 0, '发通道不进对话收件箱');

    // ④ 通道投递失败：如实记「未发到个人微信：…」（绝不假装已发）
    const deliverFail = async () => ({ ok: false, error: '微信防打扰窗口' });
    const note4 = await deliverJobResult(routingCh, { id: 'job4', name: '播报' }, { fullText: 'x' }, { deliver: deliverFail, conversations, inbox }, 'alice');
    assert.equal(note4, '（未发到个人微信：微信防打扰窗口）');

    // ⑤ 条件不足（没接会话库）→ 空注脚，退回仅面板留存
    const routingNoConv = resolveJobOutputRouting({ output: '当前对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', false);
    const note5 = await deliverJobResult(routingNoConv, { id: 'job5', name: 'x' }, { fullText: 'y' }, { deliver, inbox }, 'alice');
    assert.equal(note5, '', '没接会话库时投递环节不产注脚（结果仍在面板运行记录）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// ============ 定时任务到点·立即执行（用户 2026-07-02 真机坑：「1 分钟后帮我设计一张海报」→ 到点非但没设计，反回「请告诉我到点是哪天几点、我没有定时任务工具无法弹提醒」）============
// 病根：到点执行时后端把存下来的 job.prompt 原样当普通用户消息喂模型，全链没有「现在是触发时刻·立刻动手做·别当排程问题」的框定，
// 模型于是又把它当成"要不要排程"去反问时间。定盘星＝buildFireTimePrompt 把指令包成「到点·立即执行」消息，让模型就当用户当面请它做。
test('定时任务到点立即执行·buildFireTimePrompt：带「立即执行/触发时刻/现在」的动手指令＋原任务原文，且明令别反问时间/别说没有定时任务工具/别再登记', () => {
  const p = buildFireTimePrompt({ prompt: '帮我设计一张海报', name: '海报设计提醒' });
  // ① 必含「就是现在·立刻动手」的框定（这正是原来缺的那一环）
  assert.ok(/立即执行|触发时刻/.test(p), '要点明这是到点触发·立即执行');
  assert.ok(p.includes('现在'), '要点明触发时间就是现在');
  assert.ok(/动手|做出成品|产出/.test(p), '要命令直接动手产出成品，而不是只答应/列步骤');
  // ② 必须原样带上要执行的任务本体（模型才知道做什么）
  assert.ok(p.includes('帮我设计一张海报'), '原任务指令必须原样在内');
  // ③ ★命门·把用户真机那句错误行为逐条堵死：别反问几点、别说没有定时任务工具、别再登记新任务
  assert.ok(p.includes('到点是哪天几点') || /不要反问.*几点/.test(p), '必须明令：不要反问"到点是哪天几点"');
  assert.ok(p.includes('没有定时任务工具'), '必须明令：不要说"没有定时任务工具、无法自动提醒"');
  assert.ok(/不要再去登记|别再.*登记|不要.*创建.*定时任务/.test(p), '必须明令：别把它当排程去再登记/创建定时任务');
  // ④ 两类都要覆盖：要动手做的事→做成品；纯提醒→把提醒说出来（提醒吃药这种别真去"吃药"）
  assert.ok(p.includes('提醒') && /提醒.*说出来|说出来.*提醒/.test(p), '纯提醒类任务→直接把提醒说出来');
  // ⑤ 空指令也不崩、给出占位而非空串（防退化成"原样空 prompt"再次翻车）
  const empty = buildFireTimePrompt({ prompt: '   ' });
  assert.ok(empty.includes('立即执行') && empty.length > 20, '空任务也产出完整的立即执行框定（不退化）');
});

// 用户 2026-07-02「不单单是做海报，而是定时任务就像真人在对话窗口直接做是一样的，做文件(word/ppt/excel/pdf)等」。
// 病根：执行器 runEngineToSummary 原来只记文件**名**（files.push(ev.name)），把引擎吐的文件字节 ev.b64 丢了——
//   于是定时任务做的 Word/PPT/Excel/PDF 在对话里只剩一句"已生成 N 份"注脚，没有能点开下载的卡片（和真人对话窗口出稿不一样）。
// 定盘：执行器和交互对话 chat/jobs.ts 走**同一条下游管道**——media.saveFileB64 把 b64 落成同源小 URL → 串成 docs 下载卡片，
//   一路经 EngineRunResult.docs → deliverJobResult → StoredMessage.docs + ScheduledInbox.docs（实时弹）→ 前端出卡片、刷新仍在（权威副本在会话库）。
// 本条源码门禁钉死这条"文档字节→下载卡片"的链路各段都在（与 brandStyle 那条互补：一个管 LOGO 叠进图、一个管文档能下载）。
test('定时任务做文件像真人对话一样出下载卡片·源码门禁：执行器落盘 b64→docs，一路串到 StoredMessage/ScheduledInbox（非只报文件名）', () => {
  const ex = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  const conv = fs.readFileSync(new URL('../src/chat/conversations.ts', import.meta.url), 'utf8');
  const inbox = fs.readFileSync(new URL('../src/chat/scheduled-inbox.ts', import.meta.url), 'utf8');
  // ① 引擎吐的 file 事件字节 ev.b64 必须经 media.saveFileB64 落成同源小 URL（与 chat/jobs.ts 同一条下游管道），
  //    并串进 docItems（绝不再只 files.push(ev.name) 就把字节丢了）。
  assert.ok(
    /saveFileB64\(\s*cap\.profileDir\s*,\s*ev\.b64/.test(ex),
    '执行器必须用 media.saveFileB64(cap.profileDir, ev.b64, …) 把定时产出的文档字节落盘（和真人对话窗口出稿同一条管道）',
  );
  assert.ok(
    /docItems\.push\(\{\s*url\s*,\s*name:\s*ev\.name/.test(ex),
    '落盘得到的同源 URL 必须串进 docItems（url+文件名），供随消息出下载卡片',
  );
  // ② EngineRunResult 把 docs 列为正式契约字段，且 runEngineToSummary 结算时把 docItems 交出去。
  assert.ok(
    /docs\?:\s*Array<\{\s*url:\s*string;\s*name:\s*string;[^}]*\}>/.test(ex),
    'EngineRunResult 应声明 docs?: Array<{ url; name; mime?; ext? }>（正式契约·下载卡片）',
  );
  assert.ok(
    /docs:\s*docItems\.length\s*\?\s*docItems\s*:\s*undefined/.test(ex),
    'runEngineToSummary 结算必须把 docItems 作为 docs 交出（有才带·空则 undefined）',
  );
  // ③ deliverJobResult 回投当前/新对话时：docs 既写进会话库权威副本（StoredMessage.docs），又塞进实时收件箱（enqueue 带 docs）。
  assert.ok(
    /const msg:\s*StoredMessage\s*=\s*\{[^}]*\bdocs\b[^}]*\}/.test(ex),
    '回投对话的 StoredMessage 必须带 docs（写进会话库权威副本·刷新后卡片仍在）',
  );
  assert.ok(
    /inbox\?\.enqueue\(\s*wk\s*,\s*\{[\s\S]*?\bdocs\b[\s\S]*?\}\s*\)/.test(ex),
    'inbox.enqueue 必须带 docs（用户正开着页面时当场把下载卡片弹进对话）',
  );
  // ④ 两个落地类型都补齐 docs 字段（权威会话库 + 实时收件箱），端到端类型贯通。
  assert.ok(
    /docs\?:\s*Array<\{\s*url:\s*string;\s*name:\s*string;[^}]*\}>/.test(conv),
    'StoredMessage（会话库权威副本）应声明 docs?（否则刷新后下载卡片会丢）',
  );
  assert.ok(
    /docs\?:\s*Array<\{\s*url:\s*string;\s*name:\s*string;[^}]*\}>/.test(inbox),
    'ScheduledDelivery（实时收件箱）应声明 docs?（否则实时弹出的那条没有下载卡片）',
  );
});

// 用户 2026-07-12「继续优化」自查发现：定时任务生成的**视频**回投对话时只被"计数"、字节被丢——
//   用户收到一句「已生成视频 N 段（可在运行记录里查看）」，可那几 MB 视频其实**没处可查**（运行记录只存摘要文字，视频 base64 早随
//   runEngineToSummary 收尾丢掉了）。这既是"把失败/缺失伪装成有产出"（不假装底线），也把执行器自己反复申明的设计目标
//   「和真人在对话窗口直接对话一样」漏做了一半：图片/文档早已落盘→在对话里内联显示/可下载，**唯独视频没接上**。
// 对照真人在对话窗口直接对话（chat/jobs.ts）：生成视频会 media.saveFileB64 落成同源小 URL、以 <video> **内联播放**、随对话持久化刷新仍在。
// 定盘（与 images/docs 同一条鱼贯而下的管道·同一逻辑只留一处·改一处先摸全链）：执行器回投时也把视频落盘成 URL → EngineRunResult.videos
//   → deliverJobResult 写进 StoredMessage.videos + ScheduledInbox.videos → 前端 injectScheduledDelivery 注入 m.videos
//   （会话库权威副本刷新仍在；前端 <video> 内联渲染早已存在——real-time chat 就在用——此处只把定时产出喂给它，零新增 UI）。
// 本条源码门禁钉死这条"视频字节→内联播放"的链路各段都在（与上面文档下载卡那条互补：一个管文档能下载、一个管视频能内联播放）。
test('定时任务生成的视频像真人对话一样内联播放·源码门禁：执行器落盘 video→videos，一路串到 StoredMessage/ScheduledInbox/前端注入（非只计数丢字节）', () => {
  const ex = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  const inbox = fs.readFileSync(new URL('../src/chat/scheduled-inbox.ts', import.meta.url), 'utf8');
  const conv = fs.readFileSync(new URL('../src/chat/conversations.ts', import.meta.url), 'utf8');
  const apiChat = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  const chatHome = readChatHomeSrc();
  // ① 引擎吐的 video 事件字节，回投对话（cap 在）时必须经 media.saveFileB64 落成同源小 URL（与真人对话 chat/jobs.ts 同一条管道），
  //    串进 videoUrls（绝不再"只 videos+=1 计数、把几 MB 字节丢了"）。
  assert.ok(
    /saveFileB64\(\s*cap\.profileDir\s*,\s*ev\.video\.b64/.test(ex),
    '执行器必须用 media.saveFileB64(cap.profileDir, ev.video.b64, …) 把定时产出的视频字节落盘（和真人对话窗口同一条管道）',
  );
  assert.ok(/videoUrls\.push\(url\)/.test(ex), '落盘得到的同源 URL 必须串进 videoUrls（供随消息内联播放）');
  // ② EngineRunResult 把 videos 列为正式契约字段，结算时把 videoUrls 交出；且"未内联下发"的注脚只数真没下发的那些。
  assert.ok(/videos\?:\s*string\[\]/.test(ex), 'EngineRunResult 应声明 videos?: string[]（内联播放的视频同源 URL）');
  assert.ok(
    /videos:\s*videoUrls\.length\s*\?\s*videoUrls\s*:\s*undefined/.test(ex),
    'runEngineToSummary 结算必须把 videoUrls 作为 videos 交出（有才带·空则 undefined）',
  );
  assert.ok(
    /undeliveredVideos\s*=\s*Math\.max\(0,\s*videos\s*-\s*videoUrls\.length\)/.test(ex),
    '视频注脚只数"没随消息内联下发"的（videos − 已落盘 videoUrls），绝不把已内联的视频还谎报"去运行记录查看"',
  );
  // ③ deliverJobResult 回投当前/新对话时：videos 既写进会话库权威副本（StoredMessage.videos），又塞进实时收件箱（enqueue 带 videos）。
  assert.ok(
    /const msg:\s*StoredMessage\s*=\s*\{[^}]*\bvideos\b[^}]*\}/.test(ex),
    '回投对话的 StoredMessage 必须带 videos（写进会话库权威副本·刷新后仍能内联播放）',
  );
  assert.ok(
    /inbox\?\.enqueue\(\s*wk\s*,\s*\{[\s\S]*?\bvideos\b[\s\S]*?\}\s*\)/.test(ex),
    'inbox.enqueue 必须带 videos（用户正开着页面时当场把视频内联注入对话）',
  );
  // ④ 执行器结算把 r.videos 一路交给 deliverJobResult（别在最后一棒把视频漏了）。
  assert.ok(/videos:\s*r\.videos/.test(ex), 'deliverJobResult 调用必须带上 videos: r.videos（引擎结果的视频交到投递器手上）');
  // ⑤ 落地类型端到端贯通：会话库权威副本（早有）＋实时收件箱前后端类型都补齐 videos 字段。
  assert.ok(/videos\?:\s*string\[\]/.test(conv), 'StoredMessage（会话库权威副本）应声明 videos?（刷新后仍能内联播放）');
  assert.ok(/videos\?:\s*string\[\]/.test(inbox), 'ScheduledDelivery（后端实时收件箱）应声明 videos?（否则实时弹出的那条没有视频）');
  assert.ok(/videos\?:\s*string\[\]/.test(apiChat), 'ScheduledDelivery（前端类型）应声明 videos?（否则注入时拿不到视频字段）');
  // ⑥ 前端 injectScheduledDelivery 把 d.videos 注入消息 videos（走既有 <video> 内联渲染·与 images 同款）。
  assert.ok(
    /videos:\s*d\.videos\s*&&\s*d\.videos\.length\s*\?\s*d\.videos\s*:\s*undefined/.test(chatHome),
    '前端 injectScheduledDelivery 必须把 d.videos 注入消息的 videos（走既有 <video> 内联播放）',
  );
});

// ============ 待办并入定时任务（用户 2026-07-02「代办价值很小，并入定时任务·当分批的定时任务放排期中，做完归已完成」）============
// 用户口头交办的「待办」＝无计划的**手动任务**（manual Job），与定时任务同落一个 JobsStore、同一份清单一处逻辑（旧 TodoStore 已退役）。
// AI 用 manage_todo 增/改/删 → 后端 addManualTask/completeManualTask/removeManualTask；未完成项每轮由 renderTodoBlock 注入上下文。
test('待办并入定时任务·JobsStore 手动任务：增/幂等/完成/删除/按 id 操作/按工作区隔离/落盘复原/上限守住/绝不误伤定时任务', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-todo-'));
  try {
    const store = new JobsStore(appRoot);
    // 未完成手动任务（＝待办）：manual 且未 completedAt；list 本就 unshift 最新在前，故过滤后即新→旧。
    const openManual = (k: string) => store.list(k).filter((j) => j.manual && !j.completedAt);

    // ① 新增：返回未完成手动任务；同工作区同文本未完成 → 幂等不重复加（返回既有那条、id 不变）。
    const a1 = store.addManualTask('u', '给王总发报价单');
    assert.ok(a1 && a1.id && a1.manual === true && !a1.completedAt, '新增返回未完成手动任务');
    const a2 = store.addManualTask('u', '给王总发报价单');
    assert.equal(a2?.id, a1?.id, '同文本未完成 → 幂等，返回既有那条、不新增');
    assert.equal(openManual('u').length, 1, '幂等：未完成手动任务仍只有 1 条');

    // ② 空文本 / 空 key → null，绝不塞脏数据、绝不抛。
    assert.equal(store.addManualTask('u', '   '), null, '空文本 → null');
    assert.equal(store.addManualTask('', '随便'), null, '空 key → null');

    // ③ 多条 + 顺序：未完成在前、各自新→旧。
    store.addManualTask('u', '跟进李经理的合同');
    store.addManualTask('u', '准备下周产品培训');
    assert.deepEqual(
      openManual('u').map((j) => j.name),
      ['准备下周产品培训', '跟进李经理的合同', '给王总发报价单'],
      '未完成手动任务按新→旧',
    );

    // ④ 完成：按文本子串命中一条未完成 → 置 completedAt；从未完成清单消失、但仍留在 list（归「已完成」）。
    assert.equal(store.completeManualTask('u', '合同'), true, '按子串命中并标记完成');
    assert.ok(!openManual('u').some((j) => j.name.includes('合同')), '已完成不再出现在未完成清单');
    assert.equal(store.list('u').length, 3, 'list 仍含已完成（共 3 条）');
    assert.ok(store.list('u').find((j) => j.name.includes('合同'))?.completedAt, '被完成的那条置了 completedAt（归已完成栏）');

    // ⑤ 完成无匹配 → false，绝不误改别条。
    assert.equal(store.completeManualTask('u', '根本不存在的事'), false, '完成无匹配 → false');

    // ⑥ 删除：按文本子串命中 → 真删；无匹配 → false。
    assert.equal(store.removeManualTask('u', '报价单'), true, '按子串删除命中那条');
    assert.equal(store.list('u').length, 2, '删除后剩 2 条');
    assert.equal(store.removeManualTask('u', '压根没有'), false, '删除无匹配 → false');

    // ⑦ 按 id 完成 / 删除也支持。
    const withId = store.addManualTask('u', '带 id 操作项');
    assert.ok(withId && store.completeManualTask('u', withId.id), '按 id 标记完成');
    assert.ok(withId && store.removeManualTask('u', withId.id), '按 id 删除');

    // ⑧ 按用户/角色隔离：另一个 key 互不可见。
    store.addManualTask('v', 'v 的私密待办');
    assert.ok(!store.list('u').some((j) => j.name.includes('私密')), 'u 绝不看到 v 的待办');
    assert.equal(openManual('v').length, 1);

    // ⑨ 落盘可复原：新建同 root 的 store 能读回未完成清单（换机/重启不丢）。
    const store2 = new JobsStore(appRoot);
    assert.ok(store2.list('u').filter((j) => j.manual && !j.completedAt).length >= 1, '落盘后另起 store 能读回');

    // ⑩ 上限守住：狂加超过上限，条数被夹住（满且无已完成可淘汰时拒绝新增、绝不挤掉定时任务，不无限膨胀）。
    for (let i = 0; i < 160; i++) store.addManualTask('cap', '待办第 ' + i + ' 项');
    assert.ok(store.list('cap').length <= 100, '单工作区任务总数不超过上限');

    // ⑪ 只认 manual：定时任务绝不被「完成待办 / 删待办」误伤（它到点自动跑、不是待办清单项）。
    const sched = store.create('mix', { name: '每天八点总结群消息', schedule: '0 8 * * *', prompt: '总结群消息' });
    assert.ok(sched, '建一条真定时任务');
    assert.equal(store.completeManualTask('mix', '总结'), false, 'completeManualTask 绝不命中定时任务');
    assert.equal(store.removeManualTask('mix', '总结'), false, 'removeManualTask 绝不命中定时任务');
    assert.ok(store.get('mix', sched!.id) && !store.get('mix', sched!.id)?.completedAt, '定时任务纹丝不动（既没被删也没被置完成）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 未完成待办渲染成轮前注入块：无未完成 → 空串（零注入、零回归）；有 → 只列未完成手动任务，已完成/定时任务绝不出现。——
test('待办并入定时任务·JobsStore.renderTodoBlock：无未完成→空串；有→列未完成手动任务、已完成/定时任务绝不出现', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-todo-render-'));
  try {
    const store = new JobsStore(appRoot);
    assert.equal(store.renderTodoBlock('u'), '', '没有任何待办 → 空串（零注入、零影响）');
    store.addManualTask('u', '给王总发报价单');
    store.addManualTask('u', '跟进李经理的合同');
    store.completeManualTask('u', '合同'); // 标记完成后不应出现在注入块
    // 定时任务绝不混进「待办注入块」（它到点自动跑，不需要提醒用户去做）。
    store.create('u', { name: '每天八点总结群消息', schedule: '0 8 * * *', prompt: '总结' });
    const block = store.renderTodoBlock('u');
    assert.ok(block.includes('未完成待办'), '注入块标注这是"未完成待办"清单');
    assert.ok(block.includes('给王总发报价单'), '列出未完成项');
    assert.ok(!block.includes('跟进李经理的合同'), '已完成项绝不出现在注入块');
    assert.ok(!block.includes('每天八点总结群消息'), '定时任务绝不出现在待办注入块（它自动跑、不用提醒去做）');
    // 全部（手动待办）完成 → 又回到空串（零注入）。
    store.completeManualTask('u', '报价单');
    assert.equal(store.renderTodoBlock('u'), '', '未完成清空后 → 回到空串（零注入）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 接线门禁（源码守卫·显示==真注入/真落库红线）：routes 每轮真注入未完成手动任务（待办）、jobs 真消费 todo 事件落成手动任务、
//    bootstrap 只建 JobsStore（TodoStore 已退役）并接进 createChatRouter。任一环松掉/漏接，跑一次 npm test 立刻红。——
test('待办并入定时任务·接线门禁：routes 注入未完成手动任务 + jobs 消费 todo 事件落成手动任务 + bootstrap 只建 JobsStore（TodoStore 已退役）', () => {
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');

  // ① routes：未完成待办块须按 a.workspaceKey 从 **jobsStore** 渲染（待办即手动任务），且**真折进 memoryFinal** 才算注入。
  //   2026-08-21 极简模式旁路：minimal 时短路为空串（自动加注类·极速直答不注入），普通模式走原渲染。
  assert.ok(
    /skipRecall \|\| !jobsStore \? '' : jobsStore\.renderTodoBlock\(a\.workspaceKey\)/.test(routesSrc),
    'routes 必须按 a.workspaceKey 从 jobsStore 渲染未完成手动任务（待办）块（按角色隔离；极简模式短路不注入）',
  );
  assert.ok(
    /const historyBlock = \[[^\]]*todoBlock[^\]]*\]/.test(routesSrc) && /\{ tier: 'history', text: historyBlock \}/.test(routesSrc),
    'todoBlock 必须折进 historyBlock 并进 history 预算档才真注入（否则白算、没喂给模型）',
  );

  // ② jobs 保留入口接线；事件处理本身用真 JobsStore 验证增/改/删，而不是只查 helper 源码。
  assert.ok(/handleTodoEvent\(line, job, this\.scheduledJobs\)/.test(jobsSrc), 'jobs 必须经工具事件模块消费 todo 事件');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-todo-event-'));
  try {
    const store = new JobsStore(dir);
    const job = { id: 'job-todo-event', username: 'u', workspaceKey: 'u' };
    assert.equal(handleTodoEvent(JSON.stringify({ type: 'todo', action: 'add', text: '发报价单' }), job, store), true);
    const added = store.list('u').find((item) => item.manual && item.name === '发报价单');
    assert.ok(added && !added.completedAt, 'todo add 必须真落成未完成手动任务');
    assert.equal(handleTodoEvent(JSON.stringify({ type: 'todo', action: 'done', text: '报价单' }), job, store), true);
    assert.ok(store.list('u').find((item) => item.id === added?.id)?.completedAt, 'todo done 必须真置完成');
    assert.equal(handleTodoEvent(JSON.stringify({ type: 'todo', action: 'remove', text: '报价单' }), job, store), true);
    assert.equal(store.list('u').some((item) => item.id === added?.id), false, 'todo remove 必须真删手动任务');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ③ bootstrap：TodoStore 已彻底退役（5g「删本体·同一逻辑只留一处」）——不得再**建店/引模块**；jobsStore 必须接进 createChatRouter。
  //    按精确语义卡"真接线"（new / import），而非粗暴禁名字：解释性注释里为讲清并入缘由提一句 TodoStore 是正当文档，不算回潮。
  assert.ok(
    !/new\s+TodoStore\b/.test(bootSrc) && !/from '[^']*\/todos(\.js)?'/.test(bootSrc),
    'TodoStore 已退役：bootstrap 不得 new TodoStore、不得 import 旧 todos 模块（待办并入 jobsStore 手动任务）',
  );
  const ci = bootSrc.indexOf('createChatRouter(');
  assert.ok(ci >= 0 && bootSrc.slice(ci, ci + 900).includes('jobsStore'), 'jobsStore 必须接进 createChatRouter');
});

test('接口服务·流式出错兜底 streamErrorChunkContent（诚实·绝不把失败伪装成成功）：引擎没吐正文就出错→把错误作为正文补发让调用方看到（与非流式 error&&!text→502 同口径，SSE 头已发改不了状态码）；有正文→不打断；无错误→不加戏（逐字节零回归·也绝不假造错误）', () => {
  // 引擎没产出任何正文就出错：SSE 改不了 HTTP 状态码，只能把错误如实补发成一段正文——否则调用方收到一个空白却"成功"的流，被蒙在鼓里。
  assert.equal(streamErrorChunkContent('', '该模型额度已用尽'), '（服务出错：该模型额度已用尽）', '无正文+出错→如实浮报错误让调用方看到（绝不静默成空白成功流）');
  assert.equal(streamErrorChunkContent('', '引擎启动失败：xxx'), '（服务出错：引擎启动失败：xxx）', '引擎启动类错误同样如实浮报');
  // 有正文：正文即答复，沿用非流式"有正文就不因 error 打断"策略——不加戏（两个分支同口径）。
  assert.equal(streamErrorChunkContent('已经答了一半', '后续超时'), null, '已有正文→不因 error 打断（与非流式一致）');
  // 正常流（无错误）：绝不平白多出任何一段——逐字节零回归；空正文但也无错误（模型确实没说话）→绝不假造一个错误出来。
  assert.equal(streamErrorChunkContent('完整答复', undefined), null, '正常有正文无错误→不加戏');
  assert.equal(streamErrorChunkContent('', undefined), null, '空正文但无错误→不假造错误（诚实是双向的）');
});

test('后台 3D·扫描器状态机：好了自动送达对话+收件箱(kind=threed)并清账 / 失败·终态错误·过期如实告知并清账 / running·瞬时抖动保留再试 / 无连接保留等配置——绝不让用户干等、绝不因抖动误杀', async () => {
  delete process.env.OWLAGENT_FILES_ROOT; // 用 appDataRoot/files 作根，URL 可预期
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mediatask-scan-'));
  try {
    const store = new MediaTaskStore(appRoot);
    const media = new MediaStore(appRoot);
    const conversations = new ConversationStore(appRoot);
    const inbox = new ScheduledInbox(appRoot);
    // 先在会话库放好发起的那条对话，好核对「回投原对话」而非新开
    conversations.appendMessage('wsK', 'conv-A', { role: 'user', content: '给我做个小猫 3D', at: 1 }, { createTitle: '小猫3D' });

    let pollReturn: PollResult = { status: 'running' };
    // 注入假 poll：确定性覆盖状态机，绝不 spawn 引擎、绝不碰密钥（生产走 spawn 引擎 media-poll）
    const scanner = new MediaTaskScanner({
      store, media, conversations, inbox,
      resolveThreed: () => ({ baseURL: 'https://ark.example/v1', apiKey: 'KEY-ARK' }),
      poll: async () => pollReturn,
    });
    const addTask = (taskId: string): MediaTask => {
      const t = store.add({ kind: 'threed', taskId, model: 'doubao-seed3d', format: 'glb', title: '小猫', hasImage: true, convId: 'conv-A', workspaceKey: 'wsK', profileDir: 'alice/default', username: 'alice' });
      assert.ok(t, '登记成功');
      return t!;
    };
    const clearStore = (): void => { for (const x of store.all()) store.remove(x.id); };
    const lastAssistant = (needle: string): boolean =>
      (conversations.list('wsK').find((c) => c.id === 'conv-A')?.messages || []).some((m) => m.role === 'assistant' && m.content.includes(needle));

    // ① 成功：下载产物落盘成 docs 下载卡 → 写权威会话库 + 塞实时收件箱(kind=threed) → 清账
    clearStore();
    inbox.takeAll('wsK');
    const fakeGlb = Buffer.from('PKfake-glb-bytes').toString('base64');
    pollReturn = { status: 'succeeded', file: { b64: fakeGlb, mime: 'model/gltf-binary', ext: 'glb' } };
    addTask('TASK-OK');
    await scanner.tick();
    const okMsg = (conversations.list('wsK').find((c) => c.id === 'conv-A')!.messages).find((m) => m.role === 'assistant' && m.content.includes('已经生成好了'));
    assert.ok(okMsg, '成功产出已写进发起的那条对话（刷新即在）');
    assert.ok(okMsg!.docs && okMsg!.docs.length === 1, '带一张可下载的 docs 卡片');
    assert.match(okMsg!.docs![0].url, /^\/api\/media\/.+\.glb$/, '卡片是同源可下载 URL、扩展名 glb');
    const box = inbox.takeAll('wsK');
    assert.equal(box.length, 1, '实时收件箱里有这条送达（页面开着当场弹）');
    assert.equal(box[0].kind, 'threed', 'kind=threed·前端据此提示「3D 模型…已生成」而非「定时任务已完成」');
    assert.equal(box[0].isNew, false, '回投既有对话 isNew=false');
    assert.ok(box[0].docs && box[0].docs.length === 1, '收件箱这条也带下载卡');
    assert.equal(store.all().length, 0, '成功送达后清账（不再重复轮询）');

    // ② running：保留任务、attempts++、绝不送达
    clearStore();
    pollReturn = { status: 'running' };
    const tr = addTask('TASK-RUN');
    await scanner.tick();
    assert.equal(store.all().length, 1, 'running 保留任务继续等');
    assert.equal(store.all()[0].attempts, tr.attempts + 1, '每轮 attempts++（观测用）');
    assert.equal(inbox.takeAll('wsK').length, 0, 'running 绝不往对话送东西');

    // ③ 瞬时错误（transient=true）：保留 + 记 lastError（绝不因一次抖动误杀在飞任务）
    clearStore();
    pollReturn = { status: 'error', error: '限流 429', transient: true };
    addTask('TASK-TRANSIENT');
    await scanner.tick();
    assert.equal(store.all().length, 1, '瞬时错误保留任务下跳再试');
    assert.equal(store.all()[0].lastError, '限流 429', '记下最近一次抖动原因（诊断用）');
    assert.equal(inbox.takeAll('wsK').length, 0, '瞬时错误不打扰用户');

    // ④ 平台终态失败：如实告知「这次没成、为什么」+ 清账
    clearStore();
    pollReturn = { status: 'failed', error: '内容审核未通过' };
    addTask('TASK-FAIL');
    await scanner.tick();
    assert.ok(lastAssistant('没能生成成功'), '失败也如实回投（绝不让用户干等一份永远不来的结果）');
    assert.ok(lastAssistant('内容审核未通过'), '把真实原因带给用户');
    const failBox = inbox.takeAll('wsK');
    assert.equal(failBox[0]?.kind, 'threed', '失败告知同走 3D kind');
    assert.equal(store.all().length, 0, '终态失败后清账');

    // ⑤ 终态错误（transient=false，如密钥无 3D 权限/任务不存在）：如实告知 + 清账（别再空转）
    clearStore();
    pollReturn = { status: 'error', error: '任务不存在', transient: false };
    addTask('TASK-TERMINAL-ERR');
    await scanner.tick();
    assert.ok(lastAssistant('任务不存在'), '终态错误如实告知');
    inbox.takeAll('wsK');
    assert.equal(store.all().length, 0, '终态错误后清账');

    // ⑥ 过期（超 48h）：poll 都不调、直接短路告知 + 清账
    clearStore();
    let pollCalls = 0;
    const scannerExp = new MediaTaskScanner({
      store, media, conversations, inbox,
      resolveThreed: () => ({ baseURL: 'https://ark.example/v1', apiKey: 'KEY-ARK' }),
      poll: async () => { pollCalls++; return { status: 'running' }; },
    });
    const expired = addTask('TASK-EXPIRED');
    // 手工把 createdAt 提前到 48h+ 前（直接改台账文件，模拟一个昨天就建的老任务）
    const rawFile = JSON.parse(fs.readFileSync(path.join(appRoot, 'media-tasks.json'), 'utf-8')) as { tasks: MediaTask[] };
    const rec = rawFile.tasks.find((x) => x.id === expired.id);
    assert.ok(rec, '前置：老任务在台账里');
    rec!.createdAt = Date.now() - TASK_TTL_MS - 60_000;
    fs.writeFileSync(path.join(appRoot, 'media-tasks.json'), JSON.stringify(rawFile));
    await scannerExp.tick();
    assert.equal(pollCalls, 0, '过期任务在轮询前就短路（绝不再敲平台）');
    assert.ok(lastAssistant('超过平台留存时间'), '如实告知已过期');
    assert.equal(store.all().length, 0, '过期后清账');

    // ⑦ 拿不到 3D 连接（模型配置被删/切换）：保留任务、记 attempts，等配置回来或 TTL 到期（绝不误当失败去打扰）
    clearStore();
    inbox.takeAll('wsK');
    const scannerNoConn = new MediaTaskScanner({
      store, media, conversations, inbox,
      resolveThreed: () => null, // 当前没有可用 3D 连接
      poll: async () => { throw new Error('没连接时绝不该调 poll'); },
    });
    addTask('TASK-NOCONN');
    await scannerNoConn.tick();
    assert.equal(store.all().length, 1, '没连接时保留任务（等配置回来）');
    assert.ok((store.all()[0].lastError || '').includes('连接'), '记下「暂时查不了」原因（诊断用）');
    assert.equal(inbox.takeAll('wsK').length, 0, '没连接不误当失败去打扰用户');
    pollReturn = { status: 'succeeded', file: { b64: fakeGlb, mime: 'model/gltf-binary', ext: 'glb' } };
    await scanner.tick();
    await scanner.tick();
    assert.equal(inbox.takeAll('wsK').length, 1, '连接恢复后只交付一次');
    assert.equal(store.all().length, 0, '连接恢复后取回原任务并清账');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('补充气泡常驻即时回执（已送达·下一步读到）', () => {
  const ch = readChatHomeSrc();
  assert.ok(/class="steer-ack"/.test(ch) && /已送达[^<]*下一步/.test(ch), '补充必须有常驻回执');
});

// —— T122·批量出图：工具心跳不误杀 + 可续做标记（引擎侧发、后端侧拦） ——
test('T122 · 引擎工具心跳与批量可续做标记：heartbeat 拦下不转发前端、batch_resumable 置可续做位、普通事件照常转发', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t122-'));
  try {
    const mgr = new ChatJobManager(new MemoryStore(tmp)) as unknown as {
      jobs: Map<string, Record<string, unknown>>;
      handleLine(job: unknown, line: string): void;
    };
    const got: string[] = [];
    const job: Record<string, unknown> = {
      id: 'j-t122', username: 'u', workspaceKey: 'u', profileDir: '', convId: 'c-t122',
      model: 'm', lines: [] as string[], done: false, kind: 'chat', external: true,
      subs: new Set([(l: string) => got.push(l)]),
    };
    mgr.jobs.set('j-t122', job);

    // ① 心跳：纯服务端信号——不转发前端、不进事件缓冲（否则刷新/重连会重放一堆心跳）
    mgr.handleLine(job, JSON.stringify({ type: 'heartbeat', tool: 'make_image', elapsedMs: 30_000 }));
    assert.equal(got.length, 0, '心跳绝不转发前端');
    assert.equal((job.lines as string[]).length, 0, '心跳绝不进事件缓冲/落盘');

    // ② 批量可续做标记：置位、同样不转发
    mgr.handleLine(job, JSON.stringify({ type: 'batch_resumable', target: 10, done: 0 }));
    assert.equal(job.kbResumable, true, 'batch_resumable 必须打开「可有界自动续做」通道');
    assert.equal(got.length, 0, '可续做标记是纯服务端信号、绝不转发前端');
    assert.equal((job.lines as string[]).length, 0);

    // ③ 普通事件零回归
    mgr.handleLine(job, JSON.stringify({ type: 'delta', text: '你好' }));
    assert.equal(got.length, 1, '普通事件照常转发');
    assert.equal((job.lines as string[]).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T122 · 看门狗接线门禁：任何一行输出（含心跳）都刷新计时、可续做作业才自动重开、其余仍如实报错', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/chat/jobs.ts', import.meta.url)), 'utf8');
  assert.equal((src.match(/watchdog\.touch\(\)/g) || []).length, 2,
    '两条 spawn 路（一次性 / 常驻工作进程）都必须在 chunk 回调里刷新无进展计时');
  assert.ok(src.includes("if (ev.type === 'heartbeat') return;"), '心跳必须在 handleLine 里拦下（不转发前端、不落盘）');
  assert.ok(src.includes("ev.type === 'batch_resumable'"), '批量出图必须能置上可续做位');
  assert.ok(src.includes('const canResume = !!job.kbResumable'), '不可续做的普通作业仍走如实报错兜底（零回归）');
  // 阈值仍是唯一一套判据（绝不再立第二套「按工具类型算超时」的口径——两处口径迟早漂）
  assert.ok(src.includes('ENGINE_NO_PROGRESS_MS as NO_PROGRESS_MS') && src.includes('startEngineNoProgressWatchdog(') && !src.includes('const NO_PROGRESS_MS ='), '无进展阈值保持单一真源');
  // 镜像白名单仍是这五类：heartbeat / batch_resumable 绝不外泄给旁观者
  assert.ok(src.includes("t === 'delta' || t === 'text' || t === 'tool' || t === 'tool_result' || t === 'status'"),
    '镜像白名单必须仍是这五类');
  // 定时任务侧天然免疫：executor.consume 是 if/else if 链、无兜底 else（心跳才不会混进收件箱/通道正文）
  const exec = fs.readFileSync(fileURLToPath(new URL('../src/jobs/executor.ts', import.meta.url)), 'utf8');
  const body = exec.slice(exec.indexOf('const consume'), exec.indexOf('/* 非 JSON 行忽略 */'));
  assert.ok(body.length > 200, '必须真截到 consume 函数体（截不到＝门禁空转）');
  assert.ok(!/\}\s*else\s*\{/.test(body), 'executor.consume 不得有兜底 else，否则未知事件（含心跳）会混进收件箱/通道正文');
});

// —— T115（2026-09-05）：空回合守卫 + 作业完成权威落库 + 事件流保留 ——
//   痛点三连：① 模型什么都没说时前端只剩一条空气泡；② 结果只靠前端 PUT 落库，用户关页就丢；
//   ③ 完成 5 分钟后内存+磁盘一起清，刷新晚了成品就没了。这条门禁把三件事一次钉死。
test('T115 权威落库 + 空回合补报 + 事件流保留：无订阅也落库、空回合不落库、没人接走绝不清盘、TTL 后仍能重放到 end', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t115-'));
  const prevData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  const prevTtl = ChatJobManager.DONE_TTL_MS;
  ChatJobManager.DONE_TTL_MS = 60; // 门禁覆写成毫秒级：验「TTL 之后仍能重放到 end」，不必真等 5 分钟
  try {
    type Call = { wk: string; convId: string; msg: Parameters<ConversationStore['appendMessage']>[2]; title?: string; leadUser?: Parameters<ConversationStore['appendMessage']>[2] };
    const calls: Call[] = [];
    const realConv = new ConversationStore(tmp);
    const fakeConv = {
      appendMessage(wk: string, convId: string, msg: Parameters<ConversationStore['appendMessage']>[2], opts?: { createTitle?: string; leadUser?: Parameters<ConversationStore['appendMessage']>[2] }) {
        calls.push({ wk, convId, msg, title: opts?.createTitle, leadUser: opts?.leadUser });
        realConv.appendMessage(wk, convId, msg, opts);
      },
      appendMessageDurable(wk: string, convId: string, msg: Parameters<ConversationStore['appendMessage']>[2], opts?: { createTitle?: string; leadUser?: Parameters<ConversationStore['appendMessage']>[2] }) {
        return realConv.appendMessageDurable(wk, convId, msg, opts);
      },
    } as unknown as ConstructorParameters<typeof ChatJobManager>[13];
    const mgr = new ChatJobManager(
      new MemoryStore(tmp), undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, fakeConv,
    );
    const priv = mgr as unknown as {
      jobs: Map<string, Record<string, unknown>>;
      emit(job: unknown, line: string): void;
      finish(job: unknown): void;
      finalizeWithWechat(job: unknown): Promise<void>;
      persistInit(job: unknown): void;
      jobFile(id: string): string;
    };
    const L = (o: unknown) => JSON.stringify(o);
    const END = L({ type: 'end' });
    const mk = (id: string, convId: string, at?: number): Record<string, unknown> => {
      const job: Record<string, unknown> = {
        id, username: 'u', workspaceKey: 'ws', profileDir: 'p', convId, model: 'm',
        lines: [] as string[], done: false, subs: new Set(), kind: 'chat', assistantAt: at, convTitle: '整理一下',
      };
      priv.jobs.set(id, job);
      priv.persistInit(job);
      return job;
    };

    // ① 无订阅也落库：正文逐字拼齐 + 产物随消息进权威库，at/jobId/工作区键一个不错
    const jobA = mk('jobA-t115-x', 'conv-A', 1111);
    jobA.spawnOpts = { payload: { messages: [{ id: 'user-local-1', role: 'user', content: '整理一下' }] } };
    for (const t of ['甲', '乙', '丙']) priv.emit(jobA, L({ type: 'delta', text: t }));
    priv.emit(jobA, L({ type: 'file', url: '/api/media/p/a.docx', name: '方案', ext: 'docx' }));
    priv.emit(jobA, END);
    priv.finish(jobA);
    assert.equal(calls.length, 1, '作业收尾必须权威落库（没人订阅也要落——用户关页/断网都不能丢结果）');
    assert.equal(calls[0].msg.content, '甲乙丙', '落库正文必须与 job.lines 拼出的逐字一致');
    assert.equal((calls[0].msg.docs as Array<{ url: string }>)[0].url, '/api/media/p/a.docx', '产物必须随消息落库');
    assert.equal(calls[0].msg.at, 1111, '落库用前端带来的 assistantAt（与前端 PUT 的那条对得上）');
    assert.equal(calls[0].msg.jobId, 'jobA-t115-x', '落库必须带 jobId（去重主键）');
    assert.equal(calls[0].leadUser?.id, 'user-local-1', '后台先落库时也必须沿用前端用户消息 ID，不能在冲突合并时复制原命令');
    assert.equal(calls[0].wk, 'ws', '按工作区键落库（跨工作区绝不串）');

    // ② 空回合不落库（绝不把空气泡固化进权威库）
    const jobB = mk('jobB-t115-x', 'conv-B');
    priv.emit(jobB, END);
    priv.finish(jobB);
    assert.equal(calls.length, 1, '0 正文 0 产物的空回合绝不写进权威会话库');

    // ③ 重复重放不产生第二条：另起一轮，落库后连订阅 3 次（jobA 从此不再订阅——留给 ⑦ 验「没人接走绝不清盘」）
    const jobC = mk('jobC-t115-x', 'conv-C', 2222);
    priv.emit(jobC, L({ type: 'delta', text: '丁' }));
    priv.emit(jobC, END);
    priv.finish(jobC);
    assert.equal(calls.length, 2, '这一轮照常权威落库');
    const gotC: string[] = [];
    for (let i = 0; i < 3; i++) {
      assert.ok(mgr.subscribe('jobC-t115-x', 'u', (l) => gotC.push(l), 0, 'ws'), '已完成作业仍可订阅重放');
    }
    assert.equal(calls.length, 2, '重复重放/刷新绝不产生第二条助手消息');
    assert.equal(gotC.some((l) => l.includes('__ack__')), false, '「已送达」标记只落盘，绝不重放给前端');

    // ④ 空回合诚实补报：正常退出却零产出 → end 之前补一条可重试的错误
    const jobD = mk('jobD-t115-x', 'conv-D');
    await priv.finalizeWithWechat(jobD);
    const linesD = jobD.lines as string[];
    const errIdx = linesD.findIndex((l) => l.includes('"error"'));
    const endIdx = linesD.findIndex((l) => l === END);
    assert.ok(errIdx >= 0, '正常退出但零产出必须诚实补报，绝不留空气泡');
    const errD = JSON.parse(linesD[errIdx]) as { type: string; retryable?: boolean; error?: string };
    assert.equal(errD.retryable, true, '补报必须标 retryable（前端据此出「重新生成」而不是死路）');
    assert.match(String(errD.error), /这轮没有产出/, '补报文案要说清「这轮没有产出」');
    assert.ok(errIdx < endIdx, '补报必须赶在 end 之前（前端在 end 停流，之后发的收不到）');

    // ⑤ 补报不误伤：被用户停止的那轮、以及引擎已自报错误的那轮，都不叠第二条
    const jobE1 = mk('jobE1-t115-x', 'conv-E1');
    jobE1.cancelled = true;
    await priv.finalizeWithWechat(jobE1);
    assert.equal((jobE1.lines as string[]).some((l) => l.includes('"error"')), false, '用户主动停止的那轮不掺和');
    const jobE2 = mk('jobE2-t115-x', 'conv-E2');
    priv.emit(jobE2, L({ type: 'error', error: '引擎挂了' }));
    await priv.finalizeWithWechat(jobE2);
    assert.equal((jobE2.lines as string[]).filter((l) => l.includes('"error"')).length, 1, '已有诚实错误就绝不再叠一条');

    // 拥堵的原连接会比作业内存保留期更晚发完末帧。
    const delayed = mk('jobLate-t115-x', 'conv-L');
    let acknowledge: (() => void) | undefined;
    assert.ok(mgr.subscribe('jobLate-t115-x', 'u', (_line, ack) => { if (ack) acknowledge = ack; }, 0, 'ws', true));
    priv.emit(delayed, L({ type: 'delta', text: '完整内容' }));
    priv.emit(delayed, END);
    priv.finish(delayed);
    assert.ok(acknowledge);
    await new Promise((r) => setTimeout(r, 300)); // 等 TTL（60ms）到点
    assert.equal(priv.jobs.has('jobLate-t115-x'), false);
    assert.ok(mgr.listForUser('u', ['conv-L'], undefined, 'ws').some(j => j.jobId === 'jobLate-t115-x'));
    acknowledge();
    acknowledge();
    assert.equal(mgr.listForUser('u', ['conv-L'], undefined, 'ws').length, 0, '迟到确认不能留下未交付记录');
    assert.equal(fs.existsSync(priv.jobFile('jobLate-t115-x')), false);
    assert.equal(calls.filter(c => c.convId === 'conv-L').length, 1, '确认重入不重复提交正文');

    // ⑥ 没人接走的那份（jobA 从未被订阅过）：内存释放了，盘上还在、列表还列得出、订阅仍能重放到 end
    assert.equal(priv.jobs.has('jobA-t115-x'), false, 'TTL 到点必须释放内存（内存有界，绝不无界堆积）');
    assert.equal(fs.existsSync(priv.jobFile('jobA-t115-x')), true, '没人接走的成品盘上必须还在（绝不因晚刷新就清掉）');
    const listed = mgr.listForUser('u', ['conv-A'], undefined, 'ws');
    assert.ok(listed.some((j) => j.jobId === 'jobA-t115-x' && j.done), '内存释放后 listForUser 仍要列出盘上的成品（刷新还能取回）');
    const got: string[] = [];
    const un = mgr.subscribe('jobA-t115-x', 'u', (l) => got.push(l), 0, 'ws');
    assert.ok(un, 'TTL 过后订阅仍要能从盘上懒恢复');
    assert.ok(got.some((l) => l.includes('甲')) && got[got.length - 1] === END, 'TTL 过后仍能重放到 end');
    assert.equal(got.some((l) => l.includes('__ack__')), false, '懒恢复的重放里绝不能混进「已送达」标记行');
    // 跨用户/跨工作区照旧一律不认（BUG-34 隔离零回归）
    assert.equal(mgr.subscribe('jobA-t115-x', '别人', () => {}, 0, '别人'), null, '别人的 jobId 绝不能订阅到');

    // ⑦ 已送达的那份（jobC 被重放到过 end）到点连盘清掉、也不再列出
    assert.equal(fs.existsSync(priv.jobFile('jobC-t115-x')), false, '已送达的作业到点连盘一起清（磁盘不堆积）');
    assert.equal(mgr.listForUser('u', ['conv-C'], undefined, 'ws').length, 0, '清掉的作业绝不再出现在列表里');
  } finally {
    ChatJobManager.DONE_TTL_MS = prevTtl;
    if (prevData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T115 接线门禁：产物收集经共用真源、权威落库经 appendMessage、没人接走绝不连盘清', () => {
  const jobs = fs.readFileSync(fileURLToPath(new URL('../src/chat/jobs.ts', import.meta.url)), 'utf8');
  assert.ok(/collectJobProducts/.test(jobs), '产物收集必须走 delivery 的共用真源（绝不各写一份各漏一截）');
  assert.ok(/this\.conversations\.appendMessage\(job\.workspaceKey, job\.convId/.test(jobs),
    '作业收尾必须按工作区键权威落库（用户关页/断网也不丢结果）');
  assert.ok(/if \(job\.ackedEnd \|\| job\.external\) this\.persistRemove/.test(jobs),
    '只有「已送达」才连盘清——没人接走的结果必须留盘（刷新晚了也取得回来）');
  assert.ok(/retryable: true/.test(jobs), '空回合补报必须标 retryable（前端出「重新生成」而非死路）');
  // T117：记账族搬到 chat/job-usage.ts；口径（镜像不记账）一字未改，门禁跟着搬。
  // 用量去重在 unit/usage-tool-times.test.ts 中对同一条记录执行镜像和真实记账检查。
  const boot = fs.readFileSync(fileURLToPath(new URL('../src/server/bootstrap.ts', import.meta.url)), 'utf8');
  // （2026-09-18 其后又追加了 modelStore——部署本地模型在作业里就地登记；conversationStore 仍在原位注入）
  assert.ok(/new ChatJobManager\([^\n]*mediaTaskStore, conversationStore[,)]/.test(boot),
    'bootstrap 必须把 conversationStore 注入作业管理器（不注入＝权威落库整条不生效）');
  const conv = fs.readFileSync(fileURLToPath(new URL('../src/chat/conversations.ts', import.meta.url)), 'utf8');
  assert.ok(/jobId\?: string;/.test(conv), 'StoredMessage 必须认 jobId（权威落库与前端 PUT 的去重主键）');
});
