/**
 * 回归门禁·按域拆分（T51·2026-09-03）：本文件自原 test/regression.test.ts **纯搬移**而来（安全/权限/SSRF/路径/命令类）。
 * test 块一字未改；文件头 import 区整体照搬（允许多余）；共享 helper 在 test/regression-helpers.ts。
 * 运行：在 apps/backend 下 `npm test`（或 `npx tsx --test test/regression-security.test.ts`）。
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
import { handleConfirmEvent } from '../src/chat/job-tool-events.js';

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
import { JobsStore } from '../src/jobs/store.js';
import { resolveJobOutputRouting, deliverJobResult, deliverJobFailure, buildFireTimePrompt, EXTERNAL_CHANNELS } from '../src/jobs/executor.js';
import { ScheduledInbox } from '../src/chat/scheduled-inbox.js';
import { GatewayAccessStore, gateInbound, GATE_NOTICE } from '../src/channels/gateway-access.js';
import { KB_MAX as KB_MAX_KBTASK } from '../src/kbtask/executor.js';
import { KnowledgeVectorIndex } from '../src/knowledge/vector-store.js';
import { createKnowledgeRouter } from '../src/knowledge/routes.js';
import { Vault } from '../src/core/vault.js';
import { McpStore, DEFAULT_STDIO_ALLOWLIST, findRejectedEnvKeys, REJECT_ENV_KEYS, mcpCommandBase, mcpCommandBases } from '../src/mcp/store.js'; // T101 MCP stdio 高危门
import { createMcpRouter } from '../src/mcp/routes.js';
import { sanitizeMcpEnv } from '../src/mcp/stdio-client.js';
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
import { AccountStore, toPublicAccount, type Account } from '../src/auth/accounts.js';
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



// —— 血泪（09 篇 1.8 · logger.redact）：密钥/令牌绝不随日志落盘泄露 ——
test('redact 抹掉 sk- 形式的 API 密钥', () => {
  const out = redact('调用失败 key=sk-ABCD1234EFGH5678 已重试');
  assert.ok(!out.includes('sk-ABCD1234EFGH5678'), '原始密钥不应残留在日志里');
  assert.ok(out.includes('***'), '应替换为掩码 ***');
});

test('redact 抹掉 Bearer 令牌', () => {
  const out = redact('Authorization: Bearer abc.def-GHI_123');
  assert.ok(!out.includes('abc.def-GHI_123'), '原始令牌不应残留');
  assert.ok(out.includes('***'));
});

test('redact 抹掉 JSON 里的 api_key 值、保留键名与引号结构', () => {
  const out = redact('{"api_key":"supersecretvalue","x":1}');
  assert.ok(!out.includes('supersecretvalue'), '密钥明文不应残留');
  assert.ok(out.includes('"api_key":"***"'), '应只把值替换为 ***、结构不破');
});

// ★T108 日志脱敏对齐引擎口径：引擎 csafety「拒绝代输」认得的 16 种密钥形态，后端日志也必须一条不落地抹掉。
//    样本直接取自 engine/tests/test_csafety.py，保证两端同一批。
test('T108 redact 逐形态：16 种密钥全抹掉，且只抹密钥不吃掉上下文（排障信息不能连坐）', () => {
  const samples: Array<[string, string]> = [
    ['私钥（PEM）', '-----BEGIN RSA PRIVATE KEY-----'],
    ['API 密钥 sk-', 'sk-abcdEFGH1234567890ijklmnop'],
    ['Stripe', 'sk_live_abcd1234EFGH5678'],
    ['GitHub 令牌', 'ghp_abcdefghij1234567890ABCDEFGHIJ12'],
    ['GitHub 细粒度令牌', 'github_pat_11ABCDEFG0aBcDeFgHiJ_kLmNoPqRsT'],
    ['GitLab 令牌', 'glpat-abcdefghij1234567890'],
    ['Slack 令牌', 'xoxb-123456789012-abcdefghijklmno'],
    ['AWS 访问密钥 ID', 'AKIAIOSFODNN7EXAMPLE'],
    ['阿里云 AccessKey ID', 'LTAI5tAbCd1234EfGh5678Ij'],
    ['腾讯云 SecretId', 'AKIDz8krbsJ5yKBZQpn74WFkmLPx3gnPhESA'],
    ['Google API 密钥', 'AIzaSyA1234567890abcdefghijklmnopqrstuvw'],
    ['npm 令牌', 'npm_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['SendGrid 密钥', 'SG.abcdefghij1234567.klmnopqrstuvwxyz123456'],
    ['JWT 令牌', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456'],
    ['钱包扩展私钥 xprv', 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi'],
    ['钱包私钥 WIF', '5HpHagT65TZzG1PH3CSu63k8DbpvD8s5ip4nEB3kEsreAnchuDf'],
  ];
  for (const [name, s] of samples) {
    const out = redact(`前文 ${s} 后文`);
    assert.ok(!out.includes(s), `${name} 必须被抹掉：${out}`);
    assert.ok(out.includes('***'), `${name} 抹掉后要留打码标记：${out}`);
    assert.ok(out.includes('前文') && out.includes('后文'), `${name} 只许抹密钥、不许吃掉上下文：${out}`);
  }
});

test('T108 redact URL userinfo：账号口令抹掉、协议与主机保住（排障还看得出连的是哪台）', () => {
  const a = redact('代理 http://alice:s3cr3t@proxy.example:8080 生效');
  assert.ok(!a.includes('alice') && !a.includes('s3cr3t'), `账号口令必须抹掉：${a}`);
  assert.ok(a.includes('http://***@proxy.example:8080'), `协议与主机必须保住：${a}`);
  const b = redact('vless://00112233-4455-4677-8899-aabbccddeeff@192.0.2.42:443');
  assert.ok(!b.includes('00112233'), `节点 UUID 必须抹掉：${b}`);
  assert.ok(b.includes('vless://***@192.0.2.42:443'), `节点地址必须保住：${b}`);
  // 不带 userinfo 的正常地址一个字不动（误伤会让排障看不出请求打到哪儿）
  assert.equal(redact('GET https://api.deepseek.com/v1/models'), 'GET https://api.deepseek.com/v1/models');
});

test('T108 redact 查询参数：密钥类参数值打码、非敏感参数原样（不误伤）', () => {
  const out = redact('GET /x?key=abc123&sig=deadbeef&page=2');
  assert.ok(!out.includes('abc123') && !out.includes('deadbeef'), `密钥类参数值必须打码：${out}`);
  assert.ok(out.includes('page=2'), `非敏感参数不许误伤：${out}`);
  assert.ok(out.includes('key=***') && out.includes('sig=***'), `参数名要保住、只换值：${out}`);
  // 已有形态照旧不误伤（这几条是老门禁的口径，别被新规则连坐）
  assert.ok(redact('listen EADDRINUSE: address already in use').includes('EADDRINUSE'), '端口占用这类排障信息不许被抹');
});

test('T108 redact 真落盘：写进日志文件的那份也脱敏了（不只是内存函数）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t108-log-'));
  try {
    initFileLog(dir);
    createLogger('t108').info('已发现系统代理：http://u:p@h:1 · key sk-ABCDEFGH12345678 · token ghp_abcdefghij1234567890ABCDEFGHIJ12');
    closeFileLog();
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.log'));
    assert.ok(files.length >= 1, '必须落下日志文件');
    const txt = files.map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join('');
    assert.ok(!txt.includes('://u:'), `日志文件里绝不许出现 URL 账号口令：${txt}`);
    assert.ok(!txt.includes('sk-ABCDEFGH12345678'), '日志文件里绝不许出现 API 密钥');
    assert.ok(!txt.includes('ghp_abcdefghij1234567890ABCDEFGHIJ12'), '日志文件里绝不许出现 GitHub 令牌');
    assert.ok(txt.includes('***'), '抹掉后要留打码标记');
  } finally {
    try { closeFileLog(); } catch { /* 已关就算了 */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 安全·路径穿越护栏（对话私有工作区目录名归一）：convId 受请求体影响，绝不能借它逃出 workspace 写到别处 ——
//    routes.ts conversationWorkspaceRoot 用 convId 拼出 `conv-<safe>` 目录；convId 来自请求体（body.convId·缺省才 randomUUID）。
//    若归一不严（放行 . / \ 等），构造 convId='../../别处' 就能把私有目录拼到 workspace 之外、甚至覆盖别处文件（跨对话串档/越权写·用户隐私红线）。
//    现行护栏＝白名单 `.replace(/[^A-Za-z0-9_-]/g,'_')` + `.slice(0,80)`：只留字母数字下划线连字符·其余一律换 _·再砍到 80 字。
//    这条钉死两层：①源码里仍是这套「白名单负字符类 + 长度上限」（谁松成黑名单/去掉长度上限立刻红）；
//    ②把**从源码现取的**字符类与上限套到一批攻击样本上，证明 . / \ .. 空字节统统被中和、拼出的目录永远落在 workspace 之内。
//    （只读源码取出真护栏再套样本·不碰运行中产品·零行为改——守的是越权写/串档红线，是安全闸不是体验闸）
test('安全·对话工作区目录名归一：convId 路径穿越样本一律被白名单中和、绝逃不出 workspace（受请求体影响的高危入口）', () => {
  //   （2026-08-25 conversationWorkspaceRoot 归一到 core/engine-run.ts——从正典那里取护栏，安全属性一字不变）
  const routesSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  // ① 源码里仍是「白名单负字符类 + .slice(0, N)」这套护栏——顺手把真正的字符类与上限取出来，下面直接拿它跑样本
  const mSan = /\.replace\(\/\[\^([^\]]+)\]\/g,\s*'_'\)\s*\.slice\(0,\s*(\d+)\)/.exec(routesSrc);
  assert.ok(
    mSan,
    "routes.ts conversationWorkspaceRoot 里应有 `.replace(/[^…]/g, '_').slice(0, N)` 这套「白名单归一 + 长度上限」护栏——" +
      '找不到说明护栏被改写/移走，本闸需同步（这是 convId→对话私有目录名 的唯一防穿越关卡）',
  );
  const allowed = mSan![1]; // 期望 A-Za-z0-9_-
  const cap = Number(mSan![2]); // 期望 80
  // 防止有人偷偷把白名单放宽到允许 . / \：这三个一旦进了白名单，穿越就破防
  for (const bad of ['.', '/', '\\']) {
    assert.ok(!allowed.includes(bad), `白名单字符类不得包含 ${JSON.stringify(bad)}（含了就能拼出穿越路径）：当前类=[${allowed}]`);
  }
  assert.ok(cap > 0 && cap <= 200, `对话目录名长度上限应是个合理正数（当前 ${cap}）`);
  // ② 拿**源码现取的**字符类+上限重建归一函数，套到一批攻击样本上，逐条证明穿越被中和
  const negClass = new RegExp('[^' + allowed + ']', 'g');
  const sanitize = (s: unknown) => String(s || '').replace(negClass, '_').slice(0, cap);
  const base = path.join(os.tmpdir(), 'owlagent-trav-probe', 'workspace');
  const attacks = [
    '../../etc/passwd',
    '..\\..\\windows\\system32',
    'a/b/c',
    '....//....//x',
    'conv\u0000../x', // 含空字节
    '/abs/olute/path',
    'C:\\Windows\\x',
    '.'.repeat(50),
    'x'.repeat(200), // 超长：必须被砍到 cap 以内
    '..',
  ];
  for (const raw of attacks) {
    const safe = sanitize(raw);
    assert.ok(/^[A-Za-z0-9_-]*$/.test(safe), `归一后只应剩字母数字_-，样本 ${JSON.stringify(raw)} → ${JSON.stringify(safe)}`);
    for (const ch of ['.', '/', '\\']) {
      assert.ok(!safe.includes(ch), `归一后绝不能残留 ${JSON.stringify(ch)}，样本 ${JSON.stringify(raw)} → ${JSON.stringify(safe)}`);
    }
    assert.ok(!safe.includes('..'), `归一后绝不能残留 ..，样本 ${JSON.stringify(raw)} → ${JSON.stringify(safe)}`);
    assert.ok(safe.length <= cap, `归一后长度必须 ≤ ${cap}，样本 ${JSON.stringify(raw)} → 长度 ${safe.length}`);
    // 真去拼一把目录，证明永远落在 base 之内（path.relative 不以 .. 开头、也不是绝对路径）
    const joined = path.join(base, 'conv-' + safe);
    const rel = path.relative(base, joined);
    assert.ok(
      rel === 'conv-' + safe && !rel.startsWith('..') && !path.isAbsolute(rel),
      `拼出的对话目录必须落在 workspace 之内，样本 ${JSON.stringify(raw)} → ${joined}（相对 ${rel}）`,
    );
  }
});

// —— 安全·命令执行结构性免疫（绝不经 shell 跑子进程 → 杜绝命令注入/RCE）：请求体数据会顺着调用流进引擎子进程 ——
//    后端所有引擎调用都走 spawn(py, ['-m','owlagent_engine.cli', <子命令>], {...})：参数是**数组**、不拼 shell 字符串，
//    哪怕请求里塞了「; rm -rf 别处」之类，也只当成一个普通参数原样递给 python、绝不被 shell 解释执行。
//    原先唯一一处 execSync（读 Windows 注册表代理设置·写死的常量字符串）2026-11-22 起改成数组参数直调 reg.exe，连那层 cmd 外壳也省了。
//    这条把「绝不经 shell 跑子进程」钉死三层：①全 src 不得出现 child_process 的 `shell: true`（一旦开 shell 就有注入面）；
//    ②全 src 一处 execSync 都不许有（它天生经 shell；以前留的那一处已经没有了，只许保持 0）；
//    ③读注册表那两处必须是「程序名 + 数组参数」的直调，且键名是模块级常量（不含任何外部输入）。
//    （只读源码扫描·不碰运行中产品·零行为改——守的是命令注入/RCE 这条最高危安全红线；allow_shell/confirmed_shell 是引擎权限位、与 child_process 无关，已排除）
test('安全·命令执行结构性免疫：后端全 src 不得出现 child_process 的 shell:true，也不得出现经 shell 的 execSync（杜绝命令注入/RCE）', () => {
  const srcRoot = new URL('../src/', import.meta.url);
  const tsFiles: URL[] = [];
  const walk = (dir: URL) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(new URL(ent.name + '/', dir));
      else if (ent.name.endsWith('.ts')) tsFiles.push(new URL(ent.name, dir));
    }
  };
  walk(srcRoot);
  assert.ok(tsFiles.length > 20, `应扫到一批后端 .ts 源码（实际 ${tsFiles.length}）——扫不到说明 src 路径错了、本闸失效`);
  // ① child_process 的 shell:true 绝不出现（排除 allow_shell/confirmed_shell 这类引擎权限位：lookbehind 挡掉前缀是字母数字下划线的）
  const shellRe = /(?<![A-Za-z0-9_])['"]?shell['"]?\s*:\s*true/;
  // ② execSync 绝不用带 ${} 插值的模板串当命令（只允许写死的字符串字面量）
  const execSyncTemplateRe = /\bexecSync\s*\(\s*`[^`]*\$\{/;
  let scannedExecSync = 0;
  let regColdRead = 0; // 首次冷读系统代理：数组参数直调 reg（不经 shell）
  let regRefresh = 0; // 后台刷新系统代理：同上
  for (const f of tsFiles) {
    const txt = fs.readFileSync(f, 'utf8');
    const where = decodeURIComponent(f.pathname.replace(/^\/+/, ''));
    assert.ok(!shellRe.test(txt), `${where} 出现了 child_process 的 shell:true——绝不经 shell 跑子进程（命令注入/RCE 红线），请改回数组参数的 spawn`);
    assert.ok(!execSyncTemplateRe.test(txt), `${where} 的 execSync 用了带 \${} 插值的模板串当命令——外部输入可能被拼进 shell，请只用写死的字符串字面量`);
    if (/\bexecSync\s*\(/.test(txt)) scannedExecSync++;
    if (/execFileSync\('reg', \['query', WIN_INET_KEY\]/.test(txt)) regColdRead++;
    if (/execFile\('reg', \['query', WIN_INET_KEY\]/.test(txt)) regRefresh++;
  }
  // ② 经 shell 的 execSync 一处都不许有（原先那唯一一处已改成数组参数直调；再冒出来就是把 shell 请回来了）；
  // ③ 读注册表代理的两处（首次冷读 + 后台刷新）都必须是「程序名 + 数组参数」直调、键名用模块级常量——
  //    这两处扫得到，也证明上面的扫描没有扫空（日后若被挪走/改名，这里会提醒同步本闸）。
  assert.ok(
    scannedExecSync === 0 && regColdRead >= 1 && regRefresh >= 1,
    `读系统代理这条路必须一直不经 shell：execSync ${scannedExecSync} 处（须为 0）· 直调 reg 的冷读 ${regColdRead} 处 / 后台刷新 ${regRefresh} 处（各须至少 1）`,
  );
});

// /image/edit 的认证、付费权限、命令参数、原图传递及失败不回退由 unit/creative-http.test.ts 实际发请求验证。

// —— 安全·SSRF 防护（线索接口地址校验）：bigdata 抓取按用户配置的 endpoint 服务端发起 fetch，绝不能被诱导去探内网/本机/云元数据 ——
//    assertPublicEndpoint(rawUrl) 守在 bigdata/routes.ts 全部 6 处 fetch 入口前：协议必须 http(s)；主机若是 IP 则拒环回/私有(10、172.16-31、192.168)/链路本地(169.254·含云元数据)/CGNAT(100.64-127)/组播(>=224)；localhost、*.local、裸机名一律拒；IPv4-mapped IPv6 还原内嵌 IPv4 复判。
//    这套规则分支多、最容易在重构里悄悄漏掉某一段（尤其 169.254 元数据、::ffff: 映射、私有段紧邻边界）。直接 import 这只已 export 的纯函数喂一批攻击/正常样本，逐条钉死「内网必拒、公网必放」——任一段判断退化即红。
//    （import 已 export 的纯函数直接调·不碰运行中产品·零行为改——守的是 SSRF 这条「别让抓取器变成内网扫描器」的红线）
test('安全·SSRF 防护 assertPublicEndpoint：内网/本机/云元数据/IPv6 内部段一律拒、公网域名与公网 IP（含私有段紧邻边界）一律放', () => {
  const deny = [
    'http://127.0.0.1/x', 'http://127.0.0.1:8080/admin', 'https://localhost/x', 'http://localhost:3000',
    'http://foo.local/x', 'http://web.localhost/x', 'http://intranet/x',
    'http://10.0.0.5/x', 'http://10.255.255.255/x', 'http://172.16.0.0/x', 'http://172.31.255.255/x',
    'http://192.168.1.1/x', 'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/x', 'http://100.127.255.255/x',
    'http://0.0.0.0/x', 'http://224.0.0.1/x',
    'https://[::1]/x', 'http://[fe80::1]/x', 'http://[fc00::1]/x', 'http://[fd12:3456::1]/x',
    'http://[::ffff:127.0.0.1]/x', 'http://[::ffff:7f00:1]/x',
    'ftp://example.com/x', 'file:///etc/passwd', 'gopher://127.0.0.1/x',
    'not a url', 'http://',
  ];
  for (const url of deny) {
    assert.strictEqual(assertPublicEndpoint(url).ok, false, `SSRF 防护必须拒绝内网/本机/非法地址：${JSON.stringify(url)} 竟被放行`);
  }
  const allow = [
    'http://example.com/x', 'https://api.example.com/v1/leads', 'http://8.8.8.8/x', 'https://1.1.1.1/',
    'http://93.184.216.34/x', 'https://[2606:4700:4700::1111]/x',
    // 紧邻私有段的公网边界（钉死范围判断不许 off-by-one：差一位就是该放的被拒或该拒的被放）
    'http://172.15.255.255/x', 'http://172.32.0.1/x', 'http://100.63.255.255/x', 'http://100.128.0.1/x',
    'http://11.0.0.1/x', 'http://192.167.1.1/x', 'http://192.169.1.1/x', 'http://126.0.0.1/x', 'http://128.0.0.1/x',
    'http://223.255.255.255/x',
  ];
  for (const url of allow) {
    assert.strictEqual(assertPublicEndpoint(url).ok, true, `正常公网地址不该被误拒：${JSON.stringify(url)} 被拦了`);
  }
});

// —— 安全·AI 内置浏览器导航 SSRF（assertAgentNavigable）：与 assertPublicEndpoint 同源判定，但**放行环回**
//    （AI 跑编程工作台要真开本地 dev server），仍拦私网 LAN / 云元数据 / 链路本地 / CGNAT / 组播，防注入指令诱导探测内网。
test('安全·AI 浏览器导航 assertAgentNavigable：放行环回(127/localhost/::1)、仍拦私网与云元数据', () => {
  // 放行：环回各写法 + 公网（AI 开 dev server / 正常公网都要能开）
  const allow = [
    'http://127.0.0.1:5173/', 'http://127.0.0.1:8787/api', 'https://localhost/x', 'http://localhost:3000',
    'http://[::1]:8080/x', 'http://[::ffff:127.0.0.1]/x',
    'http://example.com/x', 'https://api.example.com/v1', 'http://8.8.8.8/x',
  ];
  for (const url of allow) {
    assert.strictEqual(assertAgentNavigable(url).ok, true, `AI 导航该放行（环回/公网）：${JSON.stringify(url)} 被误拦`);
  }
  // 仍拦：私网 LAN / 云元数据 / 链路本地 / CGNAT / 唯一本地 IPv6 / *.local / 非 http(s)
  const deny = [
    'http://10.0.0.5/x', 'http://172.16.0.1/x', 'http://192.168.1.1/x',
    'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/x',
    'http://[fe80::1]/x', 'http://[fc00::1]/x', 'http://foo.local/x',
    'file:///etc/passwd', 'ftp://example.com/x',
  ];
  for (const url of deny) {
    assert.strictEqual(assertAgentNavigable(url).ok, false, `AI 导航必须拦内网/云元数据：${JSON.stringify(url)} 竟被放行`);
  }
});

// —— 安全·「操作电脑」run_command 确认闭环：危险命令只有「用户在本通道明确确认」才放行，casual 消息绝不能误确认 ——
//    篇18 §7.2：引擎判一条 shell 命令「危险」时不直接跑、而是发 confirm 事件 → 后端 setPendingConfirm 暂存（只活一轮）。
//    下一条用户消息进来时，routes.ts 只有在「有待确认命令(pend) 且 这条消息是**明确的短肯定词**」时才注入 confirmed_shell、放行那条命令。
//    这里的安全红线：①没有 pend 绝不可能凭空确认；②**只有干净利落的肯定**才算确认——像「帮我删掉这个文件」「确认一下这个数据对不对」这种
//    既不是确认、又恰好含确认字样/动词的日常消息，绝不能被当成「确认执行那条危险命令」（否则 AI 一句闲聊就把 rm 跑了）；③确认一次性消费 + 10 分钟过期。
//    （只读 routes.ts/jobs.ts 源码取出真正的肯定词正则与一次性逻辑、再套样本·不碰运行中产品·零行为改——守的是「危险命令误执行」这条最高危红线）
test('安全·run_command 确认闭环：明确短肯定才放行危险命令、日常消息（含「删掉…」「确认一下…」）绝不误确认、且需有待确认命令+一次性消费', () => {
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  // 守卫①：注入必须以 `pend && /…/` 为前提——没有待确认命令(pend)时，肯定词再像也注入不了 confirmed_shell（确认必须针对一条真实待确认命令、不能凭空确认）
  assert.ok(
    /\bpend\s*&&\s*\/\^/.test(routesSrc),
    'confirm 注入必须有 `pend && /…/.test(...)` 守卫：没有待确认命令(pend)时绝不可注入 confirmed_shell（谁把 `pend &&` 去掉，就可能凭空确认/误执行危险命令）',
  );
  // 从源码里取出**真正那条**肯定词正则（而不是在测试里另抄一份——抄的会和生产漂移），下面直接拿它跑样本
  const mAffirm = /pend\s*&&\s*(\/\^[\s\S]*?\$\/i)\.test\(/.exec(routesSrc);
  assert.ok(
    mAffirm,
    'routes.ts 确认闭环里应有形如 `pend && /^…$/i.test(thisTurnConfirm)` 的肯定词判定（确认闸只认本轮这条·不回溯）——找不到说明这道「确认才放行」的闸被改写/移走了，需同步本门禁',
  );
  const lit = mAffirm![1]; // 形如 /^\s*(确认…|yes|ok|…)\s*[。.!！~\s]*$/i
  const lastSlash = lit.lastIndexOf('/');
  const affirmRe = new RegExp(lit.slice(1, lastSlash), lit.slice(lastSlash + 1));
  // ① 明确的短肯定词（含尾随标点/空格的口语形态）必须命中＝放行那条已确认的危险命令
  const affirmatives = [
    '确认', '确认执行', '确定', '执行', '可以', '好', '好的', '对', '是', '是的', '同意', '跑', '跑吧', '运行',
    'yes', 'y', 'ok', 'OK', 'Yes', 'sure', 'go', 'GO', 'do it', 'doit',
    '确认。', '确认！', '可以~', '好的.', '执行!', ' 确认 ', '  ok  ',
  ];
  for (const s of affirmatives) {
    assert.ok(affirmRe.test(s), `明确肯定「${s}」应被判为确认、放行那条待确认命令，却没命中——确认闭环失灵会让用户「点了确认却没反应」`);
  }
  // ② 日常/含糊/否定消息绝不能被当成确认（这是红线：一句闲聊不能把危险命令跑了）
  const nonAffirmatives = [
    '帮我删掉这个文件',          // 含「删掉」动作，但这是请求、不是对上一条危险命令的确认
    '确认一下这个数据对不对',    // 以「确认」开头，但后面还有正文 → 不是干净的确认
    '执行计划写好了吗',          // 以「执行」开头，但是在问问题
    '可以帮我看看吗',            // 以「可以」开头，但后面还有正文
    '好的，那我们继续下一步',    // 以「好的」开头，但后面跟了逗号正文
    '是的，我同意，但是先等等',  // 以「是的」开头，但其实在叫停
    '不要执行', '先别跑', '取消', '换一个命令', '删除', '别删',
    'no', 'cancel', 'nope', 'wait',
    '', '   ', '运行一下试试看效果', 'ok 但是先确认下参数',
  ];
  for (const s of nonAffirmatives) {
    assert.ok(!affirmRe.test(s), `日常/含糊/否定消息「${s}」绝不能被判成确认——否则 AI 一句闲聊就可能把危险命令(如 rm/删除)跑了（最高危红线）`);
  }
  // ③ 确认是「一次性消费 + 10 分钟过期」：takePendingConfirm 取后即删、且陈旧的不再放行（防一条确认被重复使用 / 隔很久误触发）
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  const takeIdx = jobsSrc.indexOf('takePendingConfirm(');
  assert.ok(takeIdx >= 0, 'jobs.ts 应有 takePendingConfirm —— 找不到说明确认取用逻辑被改名/移走，需同步本门禁');
  const takeBody = jobsSrc.slice(takeIdx, takeIdx + 400);
  assert.ok(
    /\.get\(key\)/.test(takeBody) && /\.delete\(key\)/.test(takeBody),
    'takePendingConfirm 必须「取后即删」(.get 之后立刻 .delete)：确认是一次性的，绝不能被同一条 pending 反复确认/重放',
  );
  assert.ok(
    /10\s*\*\s*60\s*\*\s*1000|600000/.test(takeBody),
    'takePendingConfirm 必须有 10 分钟过期判断：陈旧的待确认命令(>10min)不再放行，防隔很久后一条肯定词误触发老命令',
  );
});

// —— 安全·危险命令确认闭环「前端按钮 ↔ 后端肯定词匹配」对接（绿≠真能用的隐蔽断点）——
//    上一条钉死了**后端**：有待确认命令(pend) + 用户发「明确短肯定词」→ 注入 confirmed_shell 放行。但那条用的是测试里**写死的**肯定词样本，
//    并没把「确认执行」这个**按钮真正发出的那句话**和后端那条正则绑起来。这中间是一道跨「前端 Vue ↔ 后端 TS」的缝：
//    谁把按钮发的词改成「执行该命令」、或反过来把后端肯定词正则收紧到不含该词，确认闭环就**静默断裂**——
//    用户点了「确认执行」，命令却跑不起来（甚至点了没反应），而所有单边测试照样绿（绿≠真能用）。这条把两端**绑死**：
//    ① 从 ChatHome.vue 的 confirmRun 取出点「确认执行」真正发送的那句话；② 从 routes.ts 取出实际的肯定词正则；
//    ③ 断言①必被②命中——任一边漂移即红。顺带钉死「确认执行」按钮 @click 确实接到 confirmRun（防按钮被接到别处、徒有函数没人调）。
//    （只读前后端两端源码·套真实正则·不碰运行中产品·零行为改——守的是「点了确认＝那条命令真能跑」这条端到端可用性红线）
test('安全·确认闭环端到端：前端「确认执行」按钮发出的肯定词，必被后端确认注入的肯定词正则命中（前后端不许各改各的）', () => {
  // ① 前端直接提交卡片文字，不借用草稿或附件。
  const chatHome = readChatHomeSrc();
  const mFn = /function confirmRun\([^)]*\)\s*:\s*void\s*\{([\s\S]*?)\n\}/.exec(chatHome);
  assert.ok(mFn, 'ChatHome.vue 应有 confirmRun（点「确认执行」的处理函数）——找不到说明确认按钮逻辑被改名 / 移走，需同步本门禁');
  const mSend = /onSend\(\{\s*text:\s*'([^']+)'\s*\}\)/.exec(mFn![1]);
  assert.ok(mSend, 'confirmRun 必须向本对话单独发送确认消息');
  assert.doesNotMatch(mFn![1], /(?:input|attachments)\.value\s*=/, '确认操作不得改写用户正在编辑的草稿和附件');
  const buttonSends = mSend![1]; // 形如 '确认'
  // 顺带钉死「确认执行」按钮确实 @click 到 confirmRun（防按钮被接到别的函数、徒有 confirmRun 却没人调）
  assert.ok(/@click="confirmRun\(m\)"/.test(chatHome), 'ChatHome.vue 模板里「确认执行」按钮必须 @click="confirmRun(m)"（按钮要真接到确认逻辑上）');

  // ② 后端：真正那条肯定词正则（与上面「确认闭环」那条同源提取，绝不在测试里另抄一份——抄的会和生产漂移）
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const mAffirm = /pend\s*&&\s*(\/\^[\s\S]*?\$\/i)\.test\(/.exec(routesSrc);
  assert.ok(mAffirm, 'routes.ts 确认闭环里应有 `pend && /^…$/i.test(...)` 肯定词判定——找不到说明这道闸被改写 / 移走');
  const lit = mAffirm![1];
  const lastSlash = lit.lastIndexOf('/');
  const affirmRe = new RegExp(lit.slice(1, lastSlash), lit.slice(lastSlash + 1));

  // ③ 绑死：前端按钮发的肯定词，必被后端肯定词正则命中——否则用户点了「确认执行」命令也跑不起来
  assert.ok(
    affirmRe.test(buttonSends),
    `前端「确认执行」发出的「${buttonSends}」没被后端肯定词正则命中——确认闭环静默断裂（点确认却跑不起来）。改了任一边都要同步另一边`,
  );
});

// —— 安全·终端授予闸（后端这半边）：run_command 的开关 allow_shell 只在网页对话、且「管理员或 terminal 权限」才置 true ——
//    引擎侧已钉死「allow_shell=false 就绝不把 run_command 暴露给模型」（见引擎 test_tool_gating）；这条钉死**后端这半边**：
//    ① terminal 权限默认 false（普通用户默认拿不到终端）、管理员恒有；
//    ② 全后端**只有网页对话路由**这一处把 allow_shell 置真，且表达式必须同时认 admin 与 terminal 权限——
//       绝不能硬编码 true、绝不能凭别的弱条件开；微信网关 / 定时任务 / 工作组等通道压根不设这个标记（引擎默认关）。
//    若哪天有人在别处写下 `allow_shell: true`、或把这处门控放宽，run_command 就会泄漏进无人值守通道——这条当场红。
//    （real-value 验权限默认 + 全 src 扫描 allow_shell 赋值点·不碰运行中产品·零行为改——守的是「终端只给该给的人/通道」红线）
test('安全·终端授予闸（后端）：terminal 权限默认关、仅网页对话按「管理员或 terminal 权限」置 allow_shell，别处一律不开', () => {
  // ① 权限默认值（real-value）：普通用户 terminal 默认 false（默认拒）、管理员恒有
  assert.strictEqual(DEFAULT_USER_PERMISSIONS.terminal, false, '普通用户的 terminal 权限默认必须为 false（终端是高危能力、默认拒）');
  assert.strictEqual(adminPermissions().terminal, true, '管理员必须恒有 terminal 权限');

  // ② 全后端扫描所有 allow_shell 赋值点（类型声明是 `allow_shell?:` 带问号、不会被下面的赋值正则命中）
  const srcRoot = new URL('../src/', import.meta.url);
  const tsFiles: URL[] = [];
  const walk = (dir: URL) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(new URL(ent.name + '/', dir));
      else if (ent.name.endsWith('.ts')) tsFiles.push(new URL(ent.name, dir));
    }
  };
  walk(srcRoot);
  const assigns: { where: string; expr: string }[] = [];
  const assignRe = /allow_shell\s*:\s*([^,\n}]+)/g; // 只匹配对象字面量里的赋值
  for (const f of tsFiles) {
    const txt = fs.readFileSync(f, 'utf8');
    const where = decodeURIComponent(f.pathname.replace(/^\/+/, ''));
    let m: RegExpExecArray | null;
    while ((m = assignRe.exec(txt))) {
      const expr = m[1].trim();
      if (expr === 'boolean') continue; // 兜底：万一匹配到类型噪声，跳过
      assigns.push({ where, expr });
    }
  }
  // 必须确实扫到授予点（一个都没有说明授予逻辑被挪走/改名，本闸失效需同步）
  assert.ok(assigns.length >= 1, 'allow_shell 的赋值点一个都没扫到——授予逻辑被挪走/改名了？本闸需同步');
  // 每一处赋值都必须「权限门控」：要么恒 false，要么**同时**引用 admin 与 terminal 权限；绝不能硬编码 true / 凭弱条件开
  for (const a of assigns) {
    assert.notStrictEqual(
      a.expr.replace(/\s+/g, ''),
      'true',
      `${a.where}: allow_shell 绝不能硬编码 true（等于给所有人 / 所有通道开终端）——当前: ${a.expr}`,
    );
    const gated = a.expr === 'false' || (/\bterminal\b/.test(a.expr) && /admin/.test(a.expr));
    assert.ok(gated, `${a.where}: allow_shell 必须按「管理员或 terminal 权限」门控（或恒 false）——当前: ${a.expr}`);
  }

  // ③ 精确钉死网页对话路由那处：同时校验 admin 与 terminal 权限（既不能只看 admin、也不能只看权限位）
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(
    /allow_shell:\s*a\.role\s*===\s*'admin'\s*\|\|\s*!!a\.permissions\?\.terminal/.test(routesSrc),
    "routes.ts 网页对话的 allow_shell 应是 `a.role === 'admin' || !!a.permissions?.terminal`——这处是 run_command 的唯一授予口，松了就泄漏终端",
  );
  // 顺带钉 allow_browser（操作浏览器）：用户 2026-06-23 起做成可按账号授予的「browser」权限——放行＝管理员或被授予该权限，绝不能硬编码 true。
  assert.ok(
    /allow_browser:\s*a\.role\s*===\s*'admin'\s*\|\|\s*!!a\.permissions\?\.browser/.test(routesSrc),
    "routes.ts 的 allow_browser 应是 `a.role === 'admin' || !!a.permissions?.browser`（内置浏览器高危，管理员或被授予「操作浏览器」权限的账号才放行·网页对话）",
  );
  assert.ok(
    !/allow_browser:\s*true\b/.test(routesSrc),
    'allow_browser 绝不能硬编码 true（等于给所有人开内置浏览器）',
  );
});

// —— 安全·「操作电脑」授予闸（后端这半边）：observe_screen/list_windows/list_elements 与 operate_computer 的开关 allow_operate / allow_operate_act ——
//    操作电脑驱动的是**后端所在这台主机的整个桌面**，风险远高于浏览器（看得见整屏、手能点到任意窗口/任意 app）。用户 2026-06-23 起把它做成**可在「用户管理」按账号授予的「operate_computer（控制电脑）」权限**，不再 admin 独占——
//    放行＝**(管理员 或 被授予 operate_computer 权限) 且 该会话显式打开开关**（前端「操作电脑」/「真动手」拨上才传 body.allowOperate/allowOperateAct）；高危红线一条没松：仍必须显式打开、仍逐个动作走 confirmed_operate 确认、硬红线在引擎安全链拦死。
//    引擎侧已钉死「allow_operate(_act)=false 就绝不把对应工具暴露给模型」（见引擎 test_operate_computer 授权门）；这条钉死**后端这半边**：
//    ① 全 src 扫描所有 allow_operate / allow_operate_act 赋值点——每处都必须「恒 false，或 (引用 admin 且 引用了该会话开关 body.allowOperate(Act))」，绝不能硬编码 true / 凭弱条件开 / 漏掉显式开关把它变成「常开」；
//    ② 精确钉死网页对话路由那两处表达式（管理员或 operate_computer 权限 且 该会话开关）；外部通道（微信/官方网关/定时）压根不设这两个标记（引擎默认关）。
//    （源码扫描所有赋值点 + 精确表达式·不碰运行中产品——守的是「整机操作只给管理员或被显式授予的账号、且只在他这次明确打开时」红线）
test('安全·操作电脑授予闸（后端）：allow_operate/allow_operate_act 仅网页对话、(管理员或被授予 operate_computer)、且该会话显式打开开关才置真，别处一律不开、绝不硬编码 true', () => {
  const srcRoot = new URL('../src/', import.meta.url);
  const tsFiles: URL[] = [];
  const walk = (dir: URL) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(new URL(ent.name + '/', dir));
      else if (ent.name.endsWith('.ts')) tsFiles.push(new URL(ent.name, dir));
    }
  };
  walk(srcRoot);
  for (const key of ['allow_operate', 'allow_operate_act'] as const) {
    const toggle = key === 'allow_operate_act' ? 'allowOperateAct' : 'allowOperate';
    const assignRe = new RegExp(key + '\\s*:\\s*([^,\\n}]+)', 'g'); // 只匹配对象字面量赋值；`allow_operate?:`(带?)与 `allow_operate_act:`(带_act)都不会被 `allow_operate\s*:` 误吃
    const assigns: { where: string; expr: string }[] = [];
    for (const f of tsFiles) {
      const txt = fs.readFileSync(f, 'utf8');
      const where = decodeURIComponent(f.pathname.replace(/^\/+/, ''));
      let m: RegExpExecArray | null;
      while ((m = assignRe.exec(txt))) {
        const expr = m[1].trim();
        if (expr === 'boolean') continue; // 兜底跳过类型声明噪声
        assigns.push({ where, expr });
      }
    }
    assert.ok(assigns.length >= 1, `${key} 的赋值点一个都没扫到——授予逻辑被挪走/改名了？本闸需同步`);
    for (const a of assigns) {
      assert.notStrictEqual(
        a.expr.replace(/\s+/g, ''),
        'true',
        `${a.where}: ${key} 绝不能硬编码 true（等于给所有人/所有通道常开整机操作）——当前: ${a.expr}`,
      );
      const gated = a.expr === 'false' || (/admin/.test(a.expr) && new RegExp('body\\.' + toggle).test(a.expr))
        // ★ 2026-08-19 用户明令的**唯一受 sanction 例外**：RPA 执行口（src/rpa/routes.ts）对管理员
        //   按流程步骤所需 kind 自动补齐授权位（computeRpaGrant 纯函数·有单测钉行为）——录制回放没有
        //   「本会话显式拨开关」的语义，授权面=步骤清单本身；引擎侧硬红线（敏感落点/危险快捷键/打字密钥/
        //   急停、无人值守需确认动作照拦）一条没松。此外任何文件仍必须走 body.allowOperate(Act) 门控。
        || (/rpaGrant\?\.caps/.test(a.expr) && /src[\\/]rpa[\\/]routes\.ts/.test(a.where));
      assert.ok(
        gated,
        `${a.where}: ${key} 必须「(管理员或被授予 operate_computer 权限) 且引用该会话开关 body.${toggle}」门控（或恒 false）——当前: ${a.expr}（少了显式开关就成了"常开"，违背"只在用户这次打开时才操作整机"）`,
      );
    }
  }
  // 精确钉死网页对话路由那两处（(管理员或 operate_computer 权限) + 该会话显式开关；既不能去掉权限门、也不能去掉开关变「常开」）
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(
    /allow_operate:\s*\(a\.role\s*===\s*'admin'\s*\|\|\s*!!a\.permissions\?\.operate_computer\)\s*&&\s*body\.allowOperate\s*===\s*true/.test(routesSrc),
    "routes.ts 的 allow_operate 应是 `(a.role === 'admin' || !!a.permissions?.operate_computer) && body.allowOperate === true`（看屏幕＝整机可见的隐私敏感能力，管理员或被授予「控制电脑」权限、且这次对话明确打开）",
  );
  assert.ok(
    /allow_operate_act:\s*\(a\.role\s*===\s*'admin'\s*\|\|\s*!!a\.permissions\?\.operate_computer\)\s*&&\s*body\.allowOperateAct\s*===\s*true/.test(routesSrc),
    "routes.ts 的 allow_operate_act 应是 `(a.role === 'admin' || !!a.permissions?.operate_computer) && body.allowOperateAct === true`（真点击真打字＝最高危，管理员或被授予「控制电脑」权限、且这次对话明确打开「真动手」）",
  );
});

// —— 安全·「操作电脑·动手」确认闭环（后端这半边）：operate_computer 的改动动作只有「用户在本通道明确确认」才放行真按 ——
//    引擎判一步「会改动电脑的操作」时不直接按、而发 confirm 事件（带 kind=operate + 该步动作的**指纹**）→ 后端 setPendingConfirm(指纹,'operate') 暂存（与 run_command 共用同一只活一轮 + 10 分钟过期的暂存）。
//    下条用户消息是明确短肯定词时，routes.ts 按 pend.kind 注入 confirmed_operate（而非 confirmed_shell）→ 引擎只对**指纹一致**的那一步放行（敏感落点/危险快捷键/打字密钥仍拒）。
//    红线：①确认必须区分类型——操作的确认绝不能误注入成命令、反之亦然；②没有 pend 同样凭空确认不了（与 run_command 共用同一道 `pend && /肯定词/` 闸，由上一条 run_command 确认闭环门禁守）。
//    （只读前后端源码·零行为改——守的是「点了确认＝那一步操作真能按、且只按确认过的那一步」红线）
test('安全·操作电脑·动手确认闭环：引擎发 operate confirm(带指纹)→后端按 kind 暂存、明确肯定才注入 confirmed_operate、与 confirmed_shell 不串', () => {
  const jobsSrc = ['../src/chat/jobs.ts', '../src/chat/job-tool-events.ts']
    .map((rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8')).join('\n');
  // ① 引擎 operate confirm 事件（kind=operate + fingerprint）→ 走 operate 分支、按指纹暂存为 operate 类
  assert.ok(
    /kind\s*===\s*'operate'\s*&&\s*ev\.fingerprint/.test(jobsSrc),
    "jobs.ts 应只在 `ev.kind === 'operate' && ev.fingerprint` 时走 operate 确认分支（凭指纹、不与 run_command 命令分支混）——找不到说明动手确认没被接住",
  );
  assert.ok(
    /setPending\([^)]*ev\.fingerprint[^)]*,\s*'operate'\)/.test(jobsSrc),
    "工具事件模块收到 operate confirm 应经回调 `setPending(…ev.fingerprint…, 'operate')` 暂存动作指纹（标成 operate 类，路由才注入对的确认位）",
  );
  const pending: Array<[string, string, 'shell' | 'operate']> = [];
  const emitted: string[] = [];
  const job = { id: 'j', username: 'u', workspaceKey: 'w', convId: 'c' };
  const save = (key: string, value: string, kind: 'shell' | 'operate') => { pending.push([key, value, kind]); };
  assert.equal(handleConfirmEvent(JSON.stringify({ type: 'confirm', kind: 'operate', fingerprint: 'fp-1' }), job, save, (line) => emitted.push(line)), true);
  assert.equal(handleConfirmEvent(JSON.stringify({ type: 'confirm', command: 'dir' }), job, save, (line) => emitted.push(line)), true);
  assert.deepEqual(pending, [['w:c', 'fp-1', 'operate'], ['w:c', 'dir', 'shell']], '真实事件必须按各自类型暂存，不能串确认');
  assert.deepEqual(emitted.map((line) => JSON.parse(line).kind), ['operate', undefined]);
  // ② 路由：取出 pend 后按 kind 二选一——operate→confirmedOperate / 否则→confirmedShell；且 confirmedOperate 必在 `pend && 肯定词` 守卫内赋值（绝不闸外凭空注入）
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(
    /pend\.kind\s*===\s*'operate'\s*\)\s*confirmedOperate\s*=\s*pend\.value/.test(routesSrc),
    "routes.ts 应在 `pend.kind === 'operate'` 时把指纹注入 confirmedOperate——找不到说明动手确认没接到注入口",
  );
  assert.ok(
    /\.test\(thisTurnConfirm\)\)\s*\{[\s\S]*?confirmedOperate\s*=\s*pend\.value/.test(routesSrc),
    "confirmedOperate 必须在 `pend && /肯定词/.test(thisTurnConfirm)` 守卫块内赋值（与 confirmed_shell 同一道闸）；确认词判定刻意用「不回溯空白」的 thisTurnConfirm——本条空白时绝不拿上一条「确认」放行（安全语义·谁改回 lastUserText 回溯谁红）",
  );
  assert.ok(
    !/\.test\(lastUserText\(messages\)\)\)\s*\{[\s\S]*?confirmedOperate\s*=\s*pend\.value/.test(routesSrc),
    '确认闸绝不允许改回 lastUserText（trim 回溯）：本条空白会拿上一条「确认」放行用户没确认的危险动作（评审抓回·安全先行）',
  );
  // ③ payload 真的把指纹带给引擎放行
  assert.ok(
    /confirmed_operate:\s*confirmedOperate/.test(routesSrc),
    "routes.ts payload 应带 `confirmed_operate: confirmedOperate`——引擎据此只放行指纹一致的那一步真按",
  );
});

// —— 安全·文件读写授予闸（后端这半边）：read_file / write_file / delete_file 的开关 allow_fs_read / allow_fs_write ——
//    引擎侧已钉死「allow_fs_*=false 就绝不把对应文件工具暴露给模型」、且**不再随 allow_scheduling 回落**（见引擎 test_cli_fs_gating / test_tool_gating）。
//    这条钉死**后端这半边**的授予口径——这是最隐蔽的越权回归：曾经引擎在 payload 没传 allow_fs_* 时回落到 allow_scheduling，
//    而个人微信 / 官方网关为了开放「AI 自建定时任务」恰恰把 allow_scheduling 置 true → 于是「读 / 写 / 删文件」被顺带漏给**无人值守、无确认卡**的外部通道，
//    一条微信消息（或被注入的转发内容）就能让模型读任意本机文件回传（泄密）甚至写 / 删文件。引擎那头已焊死，这里焊死后端：
//    ① 读文件 allow_fs_read 走 files 权限（员工默认有）、写 / 删文件 allow_fs_write 走 terminal 权限（员工默认无、与 run_command 同档）——只在**网页对话**这一处按权限置真；
//    ② **外部通道（微信网关 / 官方网关）一律显式 false**——绝不能把读 / 写文件放进无人值守通道；
//    ③ 全 src 扫描：任何 allow_fs_write 赋值点都必须「false 或 管理员+terminal 门控」（写 / 删是最高危·绝不硬编码 true / 凭弱条件开）；
//       任何 allow_fs_read 赋值点都必须「false / 管理员+files 门控 / 仅编程自测只读探针(coding-preflight)」——杜绝新通道把读文件悄悄放出来。
//    （real-value 验权限默认 + 源码扫描所有赋值点·不碰运行中产品·零行为改——守的是「文件读写只给该给的人 / 通道」红线）
test('安全·文件读写授予闸（后端）：read←files / write←terminal 仅网页对话按权限置真、外部通道一律 false、全 src 无未门控的 allow_fs_* 泄漏', () => {
  // ① 权限默认值（real-value）：files 默认开（员工默认可读文件 / 用媒体库）、terminal 默认关（写 / 删文件与终端同档·默认拒）
  assert.strictEqual(DEFAULT_USER_PERMISSIONS.files, true, '普通用户 files 权限默认应为 true（读文件 / 媒体库是常规能力）');
  assert.strictEqual(DEFAULT_USER_PERMISSIONS.terminal, false, '普通用户 terminal 权限默认必须为 false（写 / 删文件与终端同档·高危默认拒）');

  // ② 精确钉死网页对话路由那处：读按 files、写按 terminal（既不能只看 admin、也不能错配权限位）
  const routesSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(
    /allow_fs_read:\s*a\.role\s*===\s*'admin'\s*\|\|\s*!!a\.permissions\?\.files/.test(routesSrc),
    "routes.ts 网页对话 allow_fs_read 应是 `a.role === 'admin' || !!a.permissions?.files`（读文件按 files 权限授予）",
  );
  assert.ok(
    /allow_fs_write:\s*a\.role\s*===\s*'admin'\s*\|\|\s*!!a\.permissions\?\.terminal/.test(routesSrc),
    "routes.ts 网页对话 allow_fs_write 应是 `a.role === 'admin' || !!a.permissions?.terminal`（写 / 删文件与 run_command 同档·按 terminal 权限授予）",
  );

  // ③ 外部通道（微信网关 + 官方网关）一律显式 false——绝不把读 / 写文件放进无人值守·无确认卡通道
  //    取该文件里这两个开关的**每一处**赋值逐一比对＝false：既证「显式写出来了」（明确拒）、又证「绝不是 true / 弱条件等真值」。
  for (const rel of ['../src/channels/gateway-reply.ts']) { // T54：个人微信 payload 并入公共核心——微信不再自持开关，此闸盯单源
    const txt = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    const grab = (key: string): string[] => {
      const re = new RegExp(key + '\\s*:\\s*([^,\\n}]+)', 'g');
      const out: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(txt))) out.push(m[1].trim());
      return out;
    };
    const reads = grab('allow_fs_read');
    const writes = grab('allow_fs_write');
    assert.ok(reads.length >= 1, `${rel}: 外部通道必须显式写出 allow_fs_read（明确拒、不靠省略默认）`);
    assert.ok(writes.length >= 1, `${rel}: 外部通道必须显式写出 allow_fs_write（明确拒、不靠省略默认）`);
    for (const v of reads) assert.strictEqual(v, 'false', `${rel}: 外部通道 allow_fs_read 只能是 false（防一条消息 / 被注入内容让模型读任意本机文件回传），实为: ${v}`);
    for (const v of writes) assert.strictEqual(v, 'false', `${rel}: 外部通道 allow_fs_write 只能是 false（写 / 删文件最高危·无确认卡通道绝不开），实为: ${v}`);
  }

  // ④ 全 src 扫描所有 allow_fs_* 赋值点（类型声明 `allow_fs_*?:` 带问号·不被赋值正则命中）
  const srcRoot = new URL('../src/', import.meta.url);
  const tsFiles: URL[] = [];
  const walk = (dir: URL) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(new URL(ent.name + '/', dir));
      else if (ent.name.endsWith('.ts')) tsFiles.push(new URL(ent.name, dir));
    }
  };
  walk(srcRoot);
  const writeAssigns: { where: string; expr: string }[] = [];
  const readAssigns: { where: string; expr: string }[] = [];
  const wRe = /allow_fs_write\s*:\s*([^,\n}]+)/g;
  const rRe = /allow_fs_read\s*:\s*([^,\n}]+)/g;
  for (const f of tsFiles) {
    const txt = fs.readFileSync(f, 'utf8');
    const where = decodeURIComponent(f.pathname.replace(/^\/+/, ''));
    let m: RegExpExecArray | null;
    while ((m = wRe.exec(txt))) { const e = m[1].trim(); if (e !== 'boolean') writeAssigns.push({ where, expr: e }); }
    while ((m = rRe.exec(txt))) { const e = m[1].trim(); if (e !== 'boolean') readAssigns.push({ where, expr: e }); }
  }
  assert.ok(writeAssigns.length >= 1, 'allow_fs_write 赋值点一个都没扫到——授予逻辑被挪走 / 改名？本闸需同步');
  assert.ok(readAssigns.length >= 1, 'allow_fs_read 赋值点一个都没扫到——授予逻辑被挪走 / 改名？本闸需同步');
  // 写 / 删文件是最高危：任何赋值都必须「false 或 管理员+terminal 门控」·绝不硬编码 true / 凭弱条件开
  for (const a of writeAssigns) {
    assert.notStrictEqual(a.expr.replace(/\s+/g, ''), 'true', `${a.where}: allow_fs_write 绝不能硬编码 true（等于给所有通道开写 / 删文件）——当前: ${a.expr}`);
    const gated = a.expr === 'false' || (/\bterminal\b/.test(a.expr) && /admin/.test(a.expr));
    assert.ok(gated, `${a.where}: allow_fs_write 必须按「管理员或 terminal 权限」门控（或恒 false）——当前: ${a.expr}`);
  }
  // 读文件次危：任何赋值都必须「false / 管理员+files 门控 / 仅编程自测只读探针(coding-preflight)」——杜绝新通道悄悄放出读文件
  for (const a of readAssigns) {
    const isPreflightProbe = /coding-preflight\.ts$/.test(a.where) && a.expr.replace(/\s+/g, '') === 'true';
    const gated = a.expr === 'false' || (/\bfiles\b/.test(a.expr) && /admin/.test(a.expr)) || isPreflightProbe;
    assert.ok(gated, `${a.where}: allow_fs_read 必须按「管理员或 files 权限」门控、或恒 false（唯一例外＝编程自测只读探针 coding-preflight 的 true）——当前: ${a.expr}`);
  }
});

// —— 安全·权限目录「零装饰位」：每一个权限开关都必须真管着一个真实功能（绝不留只显示、点了不顶用的空挡）——
//    用户 2026-06-23 的硬要求：「权限管理要和控制面板的功能对应、要真的能控制这些权限」。
//    最隐蔽的违背不是「少了个开关」，而是「多了个**管不住任何东西**的开关」——管理员勾掉它、以为关上了某功能，
//    实则那功能根本不受它管、照样能用（一种虚假的安全感，比没这开关更坏）。曾经清单里就混着 history / provider_admin / users 三个这样的空挡，已删。
//    所以这条钉死：权威清单 PERMISSION_KEYS 里的**每一项**，都必须在后端源码里至少有一处**真实设防**——
//      要么 `requirePermission('该键')` 路由守卫（整类接口按它放行 / 403），
//      要么对话能力旗标 `permissions?.该键`（据它决定是否把某高危工具暴露给引擎：files / terminal / operate_computer / browser）。
//    任何一项两种设防都搜不到 ＝ 它是个「装饰性空挡」，当场红、点名是哪一项——逼着要么给它接上真功能、要么从清单删掉，
//    绝不容忍「目录里有勾选框、却控制不了任何东西」。（注：用户管理本身按「角色＝管理员」设防、非一条可下放的权限位，本就不在 PERMISSION_KEYS 内——见 users/routes.ts。本闸纯扫源码·零行为改。）
test('安全·权限目录零装饰位：PERMISSION_KEYS 每一项都必须有真实设防（requirePermission 或 对话能力旗标），杜绝「点了不顶用」的空开关', () => {
  // 递归收齐后端全部 .ts 源码（排除权威目录文件本身——「定义一个键」不等于「设防一个键」，它列出键名只是清单、不是把守）
  const srcRoot = new URL('../src/', import.meta.url);
  const tsFiles: URL[] = [];
  const walk = (dir: URL) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(new URL(ent.name + '/', dir));
      else if (ent.name.endsWith('.ts')) tsFiles.push(new URL(ent.name, dir));
    }
  };
  walk(srcRoot);
  const haystack = tsFiles
    .filter((f) => !f.pathname.endsWith('/auth/permissions.ts'))
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');

  const orphans: string[] = [];
  for (const key of PERMISSION_KEYS) {
    // 两种「真实设防」任一命中即算这项权限真管着东西：
    //   ① 路由守卫 requirePermission('该键')；② 对话能力旗标 a.permissions?.该键（决定是否把对应高危工具暴露给引擎）
    const enforced = new RegExp(`requirePermission\\(['"]${key}['"]\\)|permissions\\??\\.${key}\\b`).test(haystack);
    if (!enforced) orphans.push(key);
  }
  assert.deepEqual(
    orphans,
    [],
    `这些权限位在后端源码里**搜不到任何真实设防**（既无 requirePermission('键') 路由守卫、也无对话能力旗标 permissions.键）——它们是「装饰性空挡」：管理员在用户管理里勾掉它、以为关了某功能，实则那功能根本不受它管、照样能用。必须给它接上真功能、或从 PERMISSION_KEYS 里删掉：${orphans.join(', ')}`,
  );
});

// —— 安全·终端授予链「最后一环」：管理员要能在「用户管理」界面里真把「终端」开关授给某个员工 ——
//    上面那条钉死了「后端→引擎」这半（terminal 权限若为真 → allow_shell 置真 → 引擎暴露 run_command）。
//    但若管理员在 UI 上**根本没有「终端」这个开关可勾**，普通员工就永远拿不到终端、这条「编程＋操作电脑」能力只剩管理员自己能用——
//    而 UI 的权限开关清单**不是写死的**，全靠 GET /users 返回的 `permissionKeys` 动态渲染（UserManager.vue 拿这份清单 v-for 出每个开关）。
//    所以「最后一环」＝① 'terminal' 必须在权威清单 PERMISSION_KEYS 里；② GET /users 必须把这份全量清单原样交给前端。
//    谁要是把 permissionKeys 从响应里删了、或截成子集漏掉 terminal，UI 上的「终端」开关就**悄悄消失**、授权链断在最后一米却没有任何报错——这条当场红。
//    （本闸直接**真调** GET /users 的生产处理函数拿真实响应体来断言，而非只扫源码字面量——证「UI 确实收得到 terminal 这个可勾项」）
test('安全·终端授予链最后一环：GET /users 真实响应体必带全量 permissionKeys 且含 terminal（管理员才有「终端」开关可授给员工）', () => {
  // ① 权威清单（real-value）：UI 渲染权限开关就是按这份清单逐个 v-for；terminal 必须在内
  assert.ok(
    (PERMISSION_KEYS as readonly string[]).includes('terminal'),
    "PERMISSION_KEYS 必须含 'terminal'——它是 UI 动态渲染权限开关的权威清单，漏了它管理员界面就没有「终端」开关",
  );

  // ② 真调生产路由处理函数：从 router 里取出 GET / 这一层、用假 res 捕获它 res.json 出来的真实响应体
  const router = createUsersRouter({ list: () => [] } as unknown as Parameters<typeof createUsersRouter>[0]);
  const stack = (router as unknown as { stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }> }).stack;
  const layer = stack.find((l) => l.route?.path === '/' && l.route.methods?.get);
  assert.ok(layer?.route, 'users 路由里应能找到 GET / 这一层——找不到说明路由结构变了、本闸需同步');
  const handle = layer!.route!.stack[0]?.handle;
  assert.equal(typeof handle, 'function', 'GET / 的生产处理函数应可取到');

  let payload: unknown = null;
  handle({}, { json: (o: unknown) => { payload = o; } }, () => {});
  const body = payload as { users?: unknown; permissionKeys?: unknown } | null;
  assert.ok(body, 'GET /users 处理函数应通过 res.json 返回了响应体（拿不到说明没真跑到，本断言不能空过）');
  assert.ok(
    Array.isArray(body!.permissionKeys),
    '响应体必须带 permissionKeys 数组——UI 全靠它动态渲染每个权限开关，丢了它管理员界面就没有任何开关可勾',
  );
  assert.ok(
    (body!.permissionKeys as string[]).includes('terminal'),
    "GET /users 返回的 permissionKeys 必须含 'terminal'——否则管理员在用户管理里没有「终端」开关、永远无法把终端授给某个员工，这条「合一」能力就成了管理员专属",
  );
  // ③ 必须是「全量原样」交付、不得截断或子集化（漏任何一项＝那项能力永远授不出去）
  assert.deepEqual(
    body!.permissionKeys,
    [...PERMISSION_KEYS],
    'GET /users 返回的 permissionKeys 必须就是后端 PERMISSION_KEYS 全量清单（UI 的开关＝这份权威清单，不得截断/子集化漏掉任何权限位）',
  );
});

// —— 安全·「操作浏览器」授予闸（后端这半边）：内置浏览器 API（/api/browser/*）只放行「内部令牌(引擎·同机) 或 管理员 或 被授予 browser 权限」——
//    用户 2026-06-23 把「操作浏览器」做成可在用户管理按账号授予的权限（browser）；本闸**真取生产 gate 中间件**跑一遍：
//    管理员放行、被授予 browser 的普通用户放行、没 browser 的普通用户 403、未登录 401——证「授了就能用、没授就真进不去」（真控、非装饰）。
//    （直接调编译自源码的 gate·非扫字面量——证 HTTP 这道闸的真实判定）
test('安全·操作浏览器授予闸（后端）：内置浏览器 API 只放行(内部令牌/管理员/被授予 browser)、无 browser 权限的普通用户 403、未登录 401', () => {
  // ① 权限默认值（real-value）：browser / operate_computer 默认关（普通用户默认拿不到这两项高危能力）、管理员恒有
  assert.strictEqual(DEFAULT_USER_PERMISSIONS.browser, false, '普通用户 browser 权限默认必须为 false（操作浏览器是高危能力·默认拒）');
  assert.strictEqual(adminPermissions().browser, true, '管理员必须恒有 browser 权限');
  assert.strictEqual(DEFAULT_USER_PERMISSIONS.operate_computer, false, '普通用户 operate_computer 权限默认必须为 false（控制电脑是高危能力·默认拒）');
  assert.strictEqual(adminPermissions().operate_computer, true, '管理员必须恒有 operate_computer 权限');

  // ② 真取生产 gate 中间件：从 browser 路由的中间件栈里取 r.use(gate) 那一层（manager/harvest 仅 handler 用、构造期不碰，传空壳即可）
  const router = createBrowserRouter({} as never, {} as never);
  const stack = (router as unknown as { stack: Array<{ route?: unknown; handle: (req: unknown, res: unknown, next: () => void) => void }> }).stack;
  const gateLayer = stack.find((l) => !l.route && typeof l.handle === 'function');
  assert.ok(gateLayer, '应能从 browser 路由栈里取到 gate 中间件——取不到说明 r.use(gate) 结构变了，本闸需同步');
  const gate = gateLayer!.handle;

  // 跑一次 gate：无内部令牌、按给定 auth 主体放/拒，返回 {passed,status,error}
  const run = (auth: unknown): { passed: boolean; status: number; error: string } => {
    let passed = false;
    let status = 0;
    let error = '';
    const res: Record<string, unknown> = { locals: { auth } };
    res.status = (c: number) => {
      status = c;
      return res;
    };
    res.json = (o: { error?: string }) => {
      error = o.error || '';
      return res;
    };
    gate({ header: () => '' }, res, () => {
      passed = true;
    });
    return { passed, status, error };
  };

  // ③ 管理员 → 放行
  assert.ok(run({ role: 'admin', permissions: adminPermissions() }).passed, '管理员必须放行进内置浏览器 API');
  // ④ 普通用户 + 被显式授予 browser → 放行（真能控制＝授了就能用）
  assert.ok(
    run({ role: 'user', permissions: { ...DEFAULT_USER_PERMISSIONS, browser: true } }).passed,
    '被授予「操作浏览器」权限的普通用户必须放行——否则授权形同虚设',
  );
  // ⑤ 普通用户 + 无 browser（默认）→ 403（真能控制＝没授就真进不去）
  const denied = run({ role: 'user', permissions: { ...DEFAULT_USER_PERMISSIONS, browser: false } });
  assert.strictEqual(denied.passed, false, '无「操作浏览器」权限的普通用户绝不能放行进内置浏览器 API');
  assert.strictEqual(denied.status, 403, '无 browser 权限访问内置浏览器 API 应 403');
  // ⑥ 未登录（无 auth 主体）→ 401
  assert.strictEqual(run(null).status, 401, '未登录访问内置浏览器 API 应 401');
});

// —— 体验·技能「管理员·跨用户批量下发 / 技能档案克隆」（需求文档 FR10 §12.3 / 开发文档 §12.3）——
//    本闸**真取生产路由处理函数**（createSkillsRouter(store, personas, accounts)）跑整条「路由→adminOnly→resolveTarget→store.copySkills/cloneProfile→统一导入管道」，
//    钉死 §12.3 全部承诺：
//      ① 仅管理员可用：普通用户调 dispatch/clone-profile/admin-users/admin-peek 一律 403、绝不写库；
//      ② 目标＝{用户,角色}：用户须真实存在、workspaceKey 须确属该用户（默认角色＝用户名 / 命名角色 r:<id>），否则该目标软失败、不连累其余目标；
//      ③ 下发＝在目标工作区生成**独立副本**（新 id、用量清零、内容/分类/说明/置顶照搬）；同名冲突复用 §11.4 策略，覆盖时旧版进**被下发用户自己的**备份区、来源＝admin-dispatch、可回滚；
//      ④ 整档克隆＝把来源工作区的全部技能整套搬过去；**诚实边界**：只搬技能本体+启用/置顶，绝不改对方账号级 skills 功能权限；
//      ⑤ 源越权防线：克隆来源只能是管理员自己的角色，绝不允许指定他人工作区为源（避免越权读他人技能）；
//      ⑥ admin/users 只回元信息（用户名/角色/工作区键/是否有 skills 权限/是否停用），admin/peek 只读、非法目标 400。
test('技能·管理员跨用户下发/克隆 §12.3（真走生产路由）：仅管理员、目标用户+角色严格校验、独立副本+同名冲突复用导入管道(覆盖留备份 origin=admin-dispatch)、整档克隆不改对方权限、源越权防线、admin-users/peek 只读', () => {
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-skills-admin-'));
  const personaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-personas-admin-'));
  const acctDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-accts-admin-'));
  try {
    const store = new SkillsStore(skillDir);
    const personas = new PersonaStore(personaDir);
    const accounts = new AccountStore(acctDir);
    const router = createSkillsRouter(store, personas, accounts);
    // 用 runRoute 跑**整条链**（含 requireAuth + adminOnly 前置守卫），才能真正验证「仅管理员」这条红线。
    const dispatchH = (req: unknown, res: unknown) => runRoute(router, 'post', '/admin/dispatch', req, res);
    const cloneH = (req: unknown, res: unknown) => runRoute(router, 'post', '/admin/clone-profile', req, res);
    const usersH = (req: unknown, res: unknown) => runRoute(router, 'get', '/admin/users', req, res);
    const peekH = (req: unknown, res: unknown) => runRoute(router, 'get', '/admin/peek', req, res);

    // 建账号：boss（管理员·调用者，默认工作区＝用户名 'boss'）、staff01（普通员工·被下发目标）。
    accounts.createUser({ username: 'boss', password: 'pw1234', role: 'admin' });
    accounts.createUser({ username: 'staff01', password: 'pw1234', role: 'user' });
    // staff01 建一个命名角色（独立工作区 r:<id>），作为「{用户,角色}」下发目标的角色那一维。
    const staffRole = personas.create('staff01', { name: '门店店长', prompt: '你是门店店长' })!;
    const staffRoleKey = staffRole.workspaceKey;
    assert.ok(staffRoleKey.startsWith('r:'), 'staff01 命名角色拿独立工作区键');

    const boss = { username: 'boss', workspaceKey: 'boss', role: 'admin', permissions: {} };
    const employee = { username: 'staff01', workspaceKey: 'staff01', role: 'user', permissions: { skills: true } };

    // boss 在自己工作区准备两条技能（带分类/说明/置顶），并攒用量，验证下发后副本清零。
    const s1 = store.create('boss', { name: '门店开业话术', category: '销售', description: '开业活动话术', prompt: '开业话术正文', pinned: true })!;
    const s2 = store.create('boss', { name: '客诉处理流程', prompt: '客诉处理标准流程' })!;
    store.recordUse('boss', s1.id);

    // ① 仅管理员：普通员工调 dispatch → 403，且绝不写入任何目标工作区。
    const rForbid = mockRes(employee);
    dispatchH({ body: { skillIds: [s1.id], targets: [{ user: 'staff01' }] } }, rForbid);
    assert.equal(rForbid.statusCode, 403, '普通用户调跨用户下发 → 403');
    assert.equal(store.list('staff01').skills.length, 0, '403 时绝不写入目标工作区');
    const rForbid2 = mockRes(employee);
    cloneH({ body: { targets: [{ user: 'staff01' }] } }, rForbid2);
    assert.equal(rForbid2.statusCode, 403, '普通用户调档案克隆 → 403');
    const rForbid3 = mockRes(employee);
    usersH({}, rForbid3);
    assert.equal(rForbid3.statusCode, 403, '普通用户调 admin/users → 403');

    // ② 入参守卫：空技能 → 400；空目标 → 400。
    const rNoSkill = mockRes(boss);
    dispatchH({ body: { skillIds: [], targets: [{ user: 'staff01' }] } }, rNoSkill);
    assert.equal(rNoSkill.statusCode, 400, '未选技能 → 400');
    const rNoTarget = mockRes(boss);
    dispatchH({ body: { skillIds: [s1.id], targets: [] } }, rNoTarget);
    assert.equal(rNoTarget.statusCode, 400, '未选目标 → 400');

    // ③ 跨用户下发：把两条技能下发给 staff01 的【默认角色】+【门店店长角色】两个目标，且混入一个不存在的用户验证软失败不连累其余。
    const rDisp = mockRes(boss);
    dispatchH(
      { body: { skillIds: [s1.id, s2.id], targets: [{ user: 'ghost-nobody' }, { user: 'staff01' }, { user: 'staff01', workspaceKey: staffRoleKey }], resolution: { default: 'keep' } } },
      rDisp,
    );
    assert.equal(rDisp.statusCode, 200);
    const dispBody = rDisp.body as { ok: boolean; source: string; results: Array<{ ok: boolean; user: string; workspaceKey?: string; error?: string; result?: { added: number } }> };
    assert.equal(dispBody.source, 'boss', '下发来源＝管理员当前工作区');
    assert.equal(dispBody.results.length, 3, '回执逐目标一一对应');
    assert.equal(dispBody.results[0]!.ok, false, '不存在的用户 → 该目标软失败');
    assert.match(dispBody.results[0]!.error || '', /不存在/, '软失败给出「目标用户不存在」原因');
    assert.equal(dispBody.results[1]!.ok, true, 'staff01 默认角色 → 成功');
    assert.equal(dispBody.results[2]!.ok, true, 'staff01 门店店长角色 → 成功');
    assert.equal(dispBody.results[1]!.result!.added, 2, '默认角色新增 2 条');

    // 校验：staff01 默认工作区拿到两条**独立副本**（新 id、用量清零、内容/分类/说明/置顶照搬）。
    const got1 = store.list('staff01').skills.find((s) => s.name === '门店开业话术')!;
    assert.ok(got1, 'staff01 拿到「门店开业话术」');
    assert.notEqual(got1.id, s1.id, '副本重新分配 id（不沿用源 id）');
    assert.equal(got1.useCount || 0, 0, '副本用量清零');
    assert.equal(got1.category, '销售', '分类照搬');
    assert.equal(got1.description, '开业活动话术', '说明照搬');
    assert.equal(got1.prompt, '开业话术正文', '内容照搬');
    assert.equal(got1.pinned, true, '置顶照搬');
    assert.equal(store.list(staffRoleKey).skills.length, 2, '门店店长角色也拿到两条');
    assert.ok((store.get('boss', s1.id)!.useCount || 0) >= 1, '源技能用量不受下发影响');

    // ④ 目标角色不属于该用户 → 软失败、绝不写入；目标与来源相同（boss→boss）→ self 跳过。
    const rBadRole = mockRes(boss);
    dispatchH({ body: { skillIds: [s1.id], targets: [{ user: 'staff01', workspaceKey: 'r:not-staffs-role' }] } }, rBadRole);
    assert.equal((rBadRole.body as { results: Array<{ ok: boolean; error?: string }> }).results[0]!.ok, false, '角色不属于该用户 → 软失败');
    assert.equal(store.list('r:not-staffs-role').skills.length, 0, '非该用户的角色工作区绝不被写入');
    const rSelf = mockRes(boss);
    dispatchH({ body: { skillIds: [s1.id], targets: [{ user: 'boss' }] } }, rSelf);
    const selfRes = (rSelf.body as { results: Array<{ ok: boolean; self?: boolean }> }).results[0]!;
    assert.equal(selfRes.ok, false, '目标＝来源 → 跳过（不算成功）');
    assert.equal(selfRes.self, true, '自我复制被标 self 跳过');

    // ⑤ 同名冲突复用 §11.4：先把 staff01 默认工作区那条改成异内容，再以 overwrite 下发 → 覆盖、旧版进 staff01 自己的备份区、来源＝admin-dispatch、可回滚。
    store.update('staff01', got1.id, { prompt: 'staff01 自己改过的开业话术' });
    const rOver = mockRes(boss);
    dispatchH({ body: { skillIds: [s1.id], targets: [{ user: 'staff01' }], resolution: { default: 'overwrite' } } }, rOver);
    assert.equal((rOver.body as { results: Array<{ result: { overwritten: number } }> }).results[0]!.result.overwritten, 1, 'overwrite → 覆盖 1');
    assert.equal(store.list('staff01').skills.find((s) => s.name === '门店开业话术')!.prompt, '开业话术正文', 'overwrite：内容已变成源内容');
    // 注：步骤里手动 store.update 改 prompt 在 §8.7 会自留一版「手动编辑前」，故备份区可能含多条；本步只验「确有一条 admin-dispatch 备份且内容/缘由正确」。
    const adminBak = store.listBackups('staff01').backups.find((b) => b.origin === 'admin-dispatch');
    assert.ok(adminBak, 'overwrite 在被下发用户自己的备份区产生 admin-dispatch 备份');
    assert.equal(adminBak!.prompt, 'staff01 自己改过的开业话术', '备份的是被覆盖的旧版（可回滚）');
    assert.equal(adminBak!.reason, '管理员下发覆盖前的版本', 'admin-dispatch 缘由人话');

    // ⑥ 整档克隆：boss 再加一条技能，克隆**全部**到 staff01 默认角色（keep）→ staff01 拿齐 boss 当前所有技能；且**绝不改 staff01 的账号权限**。
    store.create('boss', { name: '会员复购方案', prompt: '会员复购方案正文' });
    const skillsBefore = accounts.findByUsername('staff01')!.permissions; // 记录克隆前权限
    const rClone = mockRes(boss);
    cloneH({ body: { targets: [{ user: 'staff01' }], resolution: { default: 'keep' } } }, rClone);
    assert.equal((rClone.body as { ok: boolean }).ok, true, '克隆成功');
    const staffNames = new Set(store.list('staff01').skills.map((s) => s.name));
    assert.ok(staffNames.has('门店开业话术') && staffNames.has('客诉处理流程') && staffNames.has('会员复购方案'), '整档克隆＝把 boss 当前全部技能搬过去');
    assert.deepEqual(
      accounts.findByUsername('staff01')!.permissions,
      skillsBefore,
      '诚实边界：克隆只搬技能本体+启用/置顶，绝不改对方账号级权限（含 skills 功能权限）',
    );

    // ⑦ 源越权防线：克隆来源若指定为「非管理员自己的工作区」（他人/任意键）→ 400，绝不据此读他人技能。
    const rBadFrom = mockRes(boss);
    cloneH({ body: { from: { workspaceKey: 'staff01' }, targets: [{ user: 'staff01', workspaceKey: staffRoleKey }] } }, rBadFrom);
    assert.equal(rBadFrom.statusCode, 400, '以他人工作区为克隆来源 → 400');

    // ⑧ admin/users：列出所有用户 + 各角色工作区 + 是否有 skills 权限（只元信息、无技能正文）。
    const rUsers = mockRes(boss);
    usersH({}, rUsers);
    const users = (rUsers.body as { users: Array<{ username: string; role: string; hasSkillsPermission: boolean; roles: Array<{ workspaceKey: string; name: string; isDefault: boolean }> }> }).users;
    const staffRow = users.find((u) => u.username === 'staff01')!;
    assert.ok(staffRow, 'admin/users 含 staff01');
    assert.equal(staffRow.roles.find((r) => r.isDefault)!.workspaceKey, 'staff01', 'staff01 默认角色工作区＝用户名');
    assert.ok(staffRow.roles.some((r) => r.workspaceKey === staffRoleKey && r.name === '门店店长'), 'staff01 命名角色「门店店长」在列');
    assert.equal(typeof staffRow.hasSkillsPermission, 'boolean', 'hasSkillsPermission 是布尔（诚实反映是否拥有技能功能权限）');
    assert.equal(users.find((u) => u.username === 'boss')!.hasSkillsPermission, true, '管理员 hasSkillsPermission 恒 true');

    // ⑨ admin/peek：只读看某目标工作区现有技能；非法目标 → 400。
    const rPeek = mockRes(boss);
    peekH({ query: { user: 'staff01', workspaceKey: 'staff01' } }, rPeek);
    assert.ok((rPeek.body as { skills: Array<{ name: string }> }).skills.length >= 3, 'peek staff01 默认工作区看到已下发/克隆的技能');
    const rPeekBad = mockRes(boss);
    peekH({ query: { user: 'ghost-nobody' } }, rPeekBad);
    assert.equal(rPeekBad.statusCode, 400, 'peek 不存在的目标 → 400');
  } finally {
    fs.rmSync(skillDir, { recursive: true, force: true });
    fs.rmSync(personaDir, { recursive: true, force: true });
    fs.rmSync(acctDir, { recursive: true, force: true });
  }
});

// 客户项目面板需要按账号归集分散在多个会话里的资产。
//    既有数据（会话库+产物库）只读聚合成客户总览/项目时间线；时间线＝交付台账；「打开对话」＝续接项目。
test('用户分析 /projects：管理员看全部用户总览（资产+算力+主用模型）、详情含按模型分布、音频单列不计文档、普通账号越权 403', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-projects-'));
  try {
    const { ConversationStore } = await import('../src/chat/conversations.js');
    const { UsageStore } = await import('../src/usage/store.js');
    const { createProjectsRouter } = await import('../src/chat/projects-routes.js');
    const convs = new ConversationStore(dir);
    const usage = new UsageStore(dir);
    // 两个用户、各两条对话；软翼那条带文档/图/视频/音频产出（真实字段：assistant.docs/images/videos），
    // 用户消息中的上传附件不能计入交付物。
    convs.upsert('软翼', {
      id: 'c1', title: '设计200张移车机器人宣传图', updatedAt: 2000,
      messages: [
        { role: 'user', content: '设计200张', files: [{ name: '参考.mp3', mediaUrl: '/api/media/x/audio/r.mp3' }], images: ['/api/media/x/images/user-upload.png'] },
        {
          role: 'assistant', content: '开始',
          docs: [
            { name: '移车机器人宣传方案.docx', url: '/api/media/x/files/a.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' },
            { name: '宣传口播.wav', url: '/api/media/x/audio/v.wav', mime: 'audio/wav', ext: 'wav' },
          ],
          images: ['/api/media/x/images/1.png', '/api/media/x/images/2.png'],
          videos: ['/api/media/x/video/1.mp4'],
        },
      ] as never,
    });
    convs.upsert('软翼', { id: 'c2', title: '品牌定位', updatedAt: 3000, messages: [] as never });
    convs.upsert('世昌', { id: 'c3', title: '养殖户海报100张', updatedAt: 1000, messages: [] as never });
    // 删除账号后保留历史数据，但不再在在册客户面板中显示。
    convs.upsert('已删用户', { id: 'c9', title: '历史残留对话', updatedAt: 4000, messages: [] as never });
    usage.record('软翼', { model: 'gpt-5.5', outChars: 1200, ok: true });
    usage.record('软翼', { model: 'gpt-5.5', outChars: 800, ok: true });
    usage.record('软翼', { model: 'qwen-max', outChars: 500, ok: false });
    usage.record('已删用户', { model: 'gpt-5.5', outChars: 300, ok: true });
    // 在册账号（AccountStore 真源）：含在册但零数据的「翡翠」、不含「已删用户」
    const accounts = { list: () => [{ username: 'boss' }, { username: '软翼' }, { username: '世昌' }, { username: '翡翠' }] } as never;

    const admin = { username: 'boss', workspaceKey: 'boss', profileDir: 'boss', role: 'admin', permissions: { chat: true } };
    const normal = { username: '世昌', workspaceKey: '世昌', profileDir: '世昌', role: 'user', permissions: { chat: true } };
    const router = createProjectsRouter(convs, usage, accounts);

    // ① 管理员总览：名单以在册账号为准——已删用户（有数据残留）不出现、在册零数据的「翡翠」照常显示
    const r1 = mockRes(admin);
    runRouteChain(router, 'get', '/projects/overview', {}, r1);
    const b1 = r1.body as { ok: boolean; isAdmin: boolean; clients: Array<{ user: string; convCount: number; imgCount: number; docCount: number; audioCount: number; videoCount: number; lastActive: number; usage?: { count: number; ok: number; outChars: number; topModels: Array<{ model: string; count: number }> } }> };
    assert.strictEqual(r1.statusCode, 200);
    assert.ok(b1.isAdmin);
    assert.ok(!b1.clients.some((c) => c.user === '已删用户'), '已删除的用户（数据残留在库里）绝不出现在卡片墙');
    assert.strictEqual(b1.clients[0].user, '软翼', '按最近活动排序（软翼 3000 最新）');
    const feicui = b1.clients.find((c) => c.user === '翡翠');
    assert.ok(feicui, '在册但零数据的账号照常显示');
    assert.strictEqual(feicui!.convCount, 0);
    assert.strictEqual(feicui!.usage, undefined, '零调用账号不带算力行（0 次调用·成功率 — 是噪声）');
    const ruanyi = b1.clients.find((c) => c.user === '软翼')!;
    assert.strictEqual(ruanyi.convCount, 2);
    assert.strictEqual(ruanyi.imgCount, 2, '只计 assistant 产出的图（用户上传图不计）');
    assert.strictEqual(ruanyi.docCount, 1, 'assistant.docs 的文档计入、音频不计入文档（用户上传附件不计）');
    assert.strictEqual(ruanyi.audioCount, 1, 'docs 里 audio/* 的音频单列计数');
    assert.strictEqual(ruanyi.videoCount, 1, 'assistant.videos 计入视频');
    assert.strictEqual(ruanyi.lastActive, 3000);
    assert.ok(ruanyi.usage, '管理员总览带算力行');
    assert.strictEqual(ruanyi.usage!.count, 3);
    assert.strictEqual(ruanyi.usage!.outChars, 2500);
    assert.deepStrictEqual(ruanyi.usage!.topModels, [{ model: 'gpt-5.5', count: 2 }, { model: 'qwen-max', count: 1 }], '主用模型 Top2');

    // ② 管理员看软翼详情：c2 在前（最近）、c1 带图数与文档名、完整按模型分布
    const r2 = mockRes(admin);
    runRouteChain(router, 'get', '/projects/detail/:user', { params: { user: '软翼' } }, r2);
    const b2 = r2.body as { ok: boolean; timeline: Array<{ id: string; imgCount: number; videoCount: number; audioCount: number; docs: Array<{ name: string }> }>; usage?: { byModel: Array<{ model: string }>; byDay: unknown[] } };
    assert.strictEqual(r2.statusCode, 200);
    assert.strictEqual(b2.timeline[0].id, 'c2', '最近在前');
    const c1 = b2.timeline.find((t) => t.id === 'c1')!;
    assert.strictEqual(c1.imgCount, 2);
    assert.strictEqual(c1.videoCount, 1);
    assert.strictEqual(c1.audioCount, 1);
    assert.strictEqual(c1.docs[0].name, '移车机器人宣传方案.docx');
    assert.ok(b2.usage && b2.usage.byModel.length === 2 && b2.usage.byDay.length === 14, '详情带完整按模型分布与 14 天');

    // ③ 普通账号：总览只有自己；看别人的详情 403（越权闸）
    const r3 = mockRes(normal);
    runRouteChain(router, 'get', '/projects/overview', {}, r3);
    const b3 = r3.body as { isAdmin: boolean; clients: Array<{ user: string; usage?: unknown }> };
    assert.ok(!b3.isAdmin);
    assert.deepStrictEqual(b3.clients.map((c) => c.user), ['世昌'], '普通账号只看自己');
    assert.strictEqual(b3.clients[0].usage, undefined, '无 usage 权限的普通账号不带算力数据（沿用用量权限闸）');
    const r4 = mockRes(normal);
    runRouteChain(router, 'get', '/projects/detail/:user', { params: { user: '软翼' } }, r4);
    assert.strictEqual(r4.statusCode, 403, '普通账号看别人必须 403');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— C16 复核·发现 5：用户分析详情页与月度成本报表**必须是同一把尺** ——
//    详情页原先只读 username 这一个记账键，而报表读的是 keysByAccount(折算) 后的全部键：
//    同一个用户在两个页面上看到两个数（实测详情页 98%、月报 49%），还配着一句「本行全是真 token」的说明。
test('用户分析 /projects：算力行与月度成本报表同一把尺——外部通道记在角色键上的账必须一并折算进来', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-projects-fold-'));
  try {
    const { ConversationStore } = await import('../src/chat/conversations.js');
    const { UsageStore } = await import('../src/usage/store.js');
    const { createProjectsRouter } = await import('../src/chat/projects-routes.js');
    const convs = new ConversationStore(dir);
    const usage = new UsageStore(dir);
    convs.upsert('演示账号', { id: 'k1', title: '品牌全案', updatedAt: 1000, messages: [] as never });
    // 网页对话记在账号键上：全命中（新口径，带 cacheSplit 标）
    usage.record('演示账号', { model: 'claude-x', outChars: 10, ok: true, source: 'chat', inTok: 100, outTok: 10, cachedTok: 4900, cacheSplit: 1, modelCalls: 1, tokRealCalls: 1 });
    // 外部通道记在**角色工作区键**上：一次没命中、还建了缓存（这正是详情页原先看不见的那半本账）
    usage.record('r:p1', { model: 'claude-x', outChars: 10, ok: true, source: 'channel', inTok: 9800, outTok: 10, cacheWriteTok: 9800, cacheSplit: 1, modelCalls: 1, tokRealCalls: 1 });
    const personas = { ownerOfWorkspaceKey: (k: string) => (k === 'r:p1' ? '演示账号' : '') };
    const accounts = { list: () => [{ username: '演示账号' }] } as never;
    const admin = { username: 'boss', workspaceKey: 'boss', profileDir: 'boss', role: 'admin', permissions: { chat: true } };

    // ① 不给折算器（老调用形态）：只看得见账号键那半本账——这就是改动前详情页的样子
    const noFold = createProjectsRouter(convs, usage, accounts);
    const rA = mockRes(admin);
    runRouteChain(noFold, 'get', '/projects/detail/:user', { params: { user: '演示账号' } }, rA);
    const bA = rA.body as { usage?: { count: number; cachedTok?: number; cacheWriteTok?: number } };
    assert.strictEqual(bA.usage!.count, 1, '不折算时只看得见 1 笔（外部通道那笔在角色键上）');
    assert.strictEqual(bA.usage!.cacheWriteTok, 0, '外部通道建缓存多付的 9800 个 token 完全看不见');

    // ② 接上折算器（生产接线）：两半本账合成一本，与 /api/usage/report 同口径
    const router2 = createProjectsRouter(convs, usage, accounts, undefined, personas);
    const rB = mockRes(admin);
    runRouteChain(router2, 'get', '/projects/detail/:user', { params: { user: '演示账号' } }, rB);
    const bB = rB.body as { usage?: { count: number; inTok?: number; cachedTok?: number; cacheWriteTok?: number; modelCalls?: number; tokRealCalls?: number; cacheUnknownCalls?: number } };
    assert.strictEqual(bB.usage!.count, 2, '角色键上的账折回拥有者，两笔都在');
    assert.strictEqual(bB.usage!.cachedTok, 4900);
    assert.strictEqual(bB.usage!.cacheWriteTok, 9800, '外部通道那半本账不再消失');
    assert.strictEqual(bB.usage!.cacheUnknownCalls, 0, '口径列必须往外带——不带的话面板会拿老账照样算出个百分比');

    // ③ 与 /api/usage/report 逐字对账：同一个用户，两处的 token 合计必须一分不差
    const { createUsageRouter } = await import('../src/usage/routes.js');
    const usageRouter = createUsageRouter(usage, accounts, undefined, personas);
    const now = new Date(Date.now() + 8 * 3600_000);
    const rC = mockRes({ ...admin, role: 'admin' });
    runRouteChain(usageRouter, 'get', '/report', { query: { y: String(now.getUTCFullYear()), m: String(now.getUTCMonth() + 1) } }, rC);
    const bC = rC.body as { rows: Array<{ user: string; cachedTok: number; cacheWriteTok: number; inTok: number; cacheUnknownCalls: number }> };
    const row = bC.rows.find((x) => x.user === '演示账号');
    assert.ok(row, '月报里应有这个账号');
    assert.strictEqual(row!.cachedTok, bB.usage!.cachedTok, '命中量两处必须相同');
    assert.strictEqual(row!.cacheWriteTok, bB.usage!.cacheWriteTok, '缓存写入量两处必须相同');
    assert.strictEqual(row!.inTok, bB.usage!.inTok, '输入量两处必须相同');
    assert.strictEqual(row!.cacheUnknownCalls, bB.usage!.cacheUnknownCalls, '口径口两处必须相同（否则一个页面出比值、另一个不出）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 安全·三项高危权限（编程功能 terminal / 控制电脑 operate_computer / 操作浏览器 browser）的「默认开关」策略 ——
//    用户 2026-06-21 / 2026-06-23 两度明令：**管理员账号默认全部权限开放**、**普通用户这三项高危能力默认全关**。
//    上面几条分别钉死了「权限默认值函数（DEFAULT_USER_PERMISSIONS / adminPermissions）」「网页对话的授予表达式」「UI 开关清单」。
//    但**把角色接到默认权限的那一行**——账户**新建**时 `role === 'admin' ? adminPermissions() : normalizePermissions(...)`（accounts.ts createUser）——
//    才是真正决定「一个刚建的账号到底拿到哪些权限」的接线，也是最隐蔽的回归口：若有人把那行重构成「两种角色都走 normalizePermissions」，
//    新建的管理员就会**悄悄拿到三项全 false**（默认关），「管理员默认全开」这条用户明令当场失效，而上面那些静态默认值的断言**全都照常绿**（它们没测创建这一步）。
//    所以这条**真用 AccountStore.createUser 建一个管理员、一个普通员工**，断言落库后的权限恰好满足用户的策略：
//      ① 管理员 → 三项（terminal/operate_computer/browser）全 true、且 files=true（电脑操作整套默认开）；
//      ② 普通员工 → 三项全 false（编程功能/控制电脑/操作浏览器 默认都拿不到，与用户明令一致）；
//      ③ 连 role 都没填（默认落 'user'）→ 同样三项全 false（绝不能因「忘了指定角色」反而默认把高危能力放出去）。
//    （真临时目录 + 真建账户走真创建路径·跑完自清·不碰运行中产品——盯的就是「角色→默认权限」这条接线不被改坏）
test('安全·三项高危权限默认开关策略：新建管理员默认全开、新建普通用户(含未填角色)三项全关——真走 createUser 落库路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-acctdefaults-'));
  try {
    const store = new AccountStore(dir);
    const HIGH_RISK = ['terminal', 'operate_computer', 'browser'] as const; // 编程功能 / 控制电脑 / 操作浏览器

    // ① 普通员工：三项高危默认全关（编程功能/控制电脑/操作浏览器 都拿不到）
    const emp = store.createUser({ username: 'employee01', password: 'pw1234', role: 'user' });
    for (const k of HIGH_RISK) {
      assert.strictEqual(
        emp.permissions[k],
        false,
        `新建普通用户的 ${k} 权限必须默认 false`,
      );
    }

    // ② 管理员：三项高危 + files 默认全开（「编程＋操作电脑＋操作浏览器」整套默认就能用、不必有人再去勾）
    const boss = store.createUser({ username: 'boss-admin', password: 'pw1234', role: 'admin' });
    for (const k of HIGH_RISK) {
      assert.strictEqual(
        boss.permissions[k],
        true,
        `新建管理员的 ${k} 权限必须默认 true`,
      );
    }
    assert.strictEqual(
      boss.permissions.files,
      true,
      '新建管理员的 files 权限也必须默认 true（管理员的「操作电脑」整套默认开，读文件含在内）',
    );

    // ③ 连 role 都没填（默认落 user）→ 三项仍全 false：绝不能因「忘了指定角色」就把高危能力默认放出去
    const noRole = store.createUser({ username: 'someone', password: 'pw1234' });
    for (const k of HIGH_RISK) {
      assert.strictEqual(
        noRole.permissions[k],
        false,
        `未指定 role 的新用户应默认落为普通用户、${k} 默认关闭（默认安全：忘了填角色绝不反而放出高危能力）`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 角色/人设默认开 + 存量迁移：出厂给每个用户播 8 个专家角色（含首席品牌官），用户须能看见 ——
//    用户 2026-06-30 实机指出「新建的用户角色/人设页面没有 8 个专家角色」。根因＝profiles（角色/人设）权限旧默认 false：
//    出厂播种确实给新用户装了 8 角色（各带记忆/知识库/技能），但 GET /api/personas 被 requirePermission('profiles') 挡 403、
//    顶栏切换角色按钮也被 v-if 隐藏 → 用户看不到本应自带的 8 角色（面板退化成「默认助手＋推荐人设」空态，正是截图那样）。
//    修＝① profiles 默认抬到 true（角色/人设是纯自助能力·不涉他人/不系统级/不高危，且出厂角色须可见）；
//        ② 一次性迁移 profilesDefaultOpen 把改动之前建的老账号 false→true，且只跑一次（跑过后管理员再手动关掉绝不复活、尊重显式选择）。
//    本闸 real-value 验默认 + 真走 createUser/runStartupMigrations 落库路径（真临时目录·跑完自清·不碰运行中产品）。
test('安全·角色/人设默认开 + 存量迁移：新用户 profiles 默认 true、profilesDefaultOpen 把存量 false→true 且只跑一次（不复活管理员关掉的）', () => {
  // ① 默认值（real-value）：profiles 默认开、管理员恒有
  assert.strictEqual(DEFAULT_USER_PERMISSIONS.profiles, true, '普通用户 profiles 权限默认应为 true（角色/人设是自助能力，且出厂自带的 8 角色须对其可见）');
  assert.strictEqual(adminPermissions().profiles, true, '管理员必须恒有 profiles 权限');

  type UF = { users: Array<{ username: string; role: string; permissions: Record<string, boolean> }>; migrations?: Record<string, boolean> };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-profmig-'));
  const usersFile = path.join(dir, 'users.json');
  const readUF = (): UF => JSON.parse(fs.readFileSync(usersFile, 'utf8')) as UF;
  const writeUF = (v: UF): void => fs.writeFileSync(usersFile, JSON.stringify(v));
  const profOf = (v: UF, name: string): boolean | undefined => v.users.find((x) => x.username === name)?.permissions.profiles;
  try {
    const store = new AccountStore(dir);
    store.ensureBuiltinAdmin();
    // ② 新建用户：profiles 默认 true（真走 createUser 落库路径）
    const u = store.createUser({ username: 'emp', password: 'pw1234', role: 'user' });
    assert.strictEqual(u.permissions.profiles, true, '新建普通用户的 profiles 必须默认 true');

    // ③ 模拟「改动之前建的老账号」：把 emp 的 profiles 改回 false、抹掉迁移账本（让迁移有机会跑）
    {
      const raw = readUF();
      raw.users.find((x) => x.username === 'emp')!.permissions.profiles = false;
      delete raw.migrations;
      writeUF(raw);
    }
    store.runStartupMigrations(); // 迁移：false → true，并写下 profilesDefaultOpen 账本
    {
      const raw = readUF();
      assert.strictEqual(profOf(raw, 'emp'), true, '存量用户的 profiles 应被迁移为 true（出厂 8 角色对其可见）');
      assert.strictEqual(raw.migrations?.profilesDefaultOpen, true, '迁移须写下 profilesDefaultOpen 账本（据此只跑一次）');
    }

    // ④ 只跑一次 + 尊重管理员显式选择：事后管理员把 emp 的 profiles 关掉，再次迁移绝不复活
    {
      const raw = readUF();
      raw.users.find((x) => x.username === 'emp')!.permissions.profiles = false; // 管理员显式关（账本仍在）
      writeUF(raw);
    }
    store.runStartupMigrations(); // 账本已有 → 直接跳过，绝不重写
    assert.strictEqual(profOf(readUF(), 'emp'), false, '迁移只跑一次：管理员事后关掉的 profiles 绝不能被下次启动重新打开');

    // ⑤ 迁移绝不动管理员（role==='admin' 被显式跳过；管理员恒全开本就 true）
    assert.notStrictEqual(profOf(readUF(), 'admin'), false, '迁移绝不把管理员的 profiles 改成 false（管理员恒全开）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 用旧版用户文件实际保存的键构造快照，避免预先补齐需要由被测代码补齐的权限。
function legacyAccount(role: Account['role']): Account {
  const admin = role === 'admin';
  const legacy = admin
    ? { chat: true, history: true, models: true, terminal: true, provider_admin: true, users: true }
    : { chat: true, history: true, terminal: true };
  const permissions = { ...DEFAULT_USER_PERMISSIONS };
  for (const key of PERMISSION_KEYS) {
    if (!(key in legacy)) Reflect.deleteProperty(permissions, key);
  }
  Object.assign(permissions, legacy);
  assert.deepStrictEqual(permissions, legacy);
  return {
    username: admin ? 'admin' : 'old-emp', passwordHash: 'x', passwordSalt: 'y', role,
    profileDir: admin ? 'default' : 'u-x', modelAccess: { mode: 'all' }, permissions,
    disabled: false, createdAt: 1, updatedAt: 1,
  };
}

// —— 安全·「管理员恒为全开」对**陈旧存储快照**也必须成立：toPublicAccount 实时按当前权威清单算、绝不回放过期快照 ——
//    用户 2026-06-23 实机发现：用户管理里内置 admin 的「控制电脑 / 操作浏览器」没勾——可面板明写着「管理员恒为全开」。
//    根因＝内置 admin 的 users.json 是**早于**这两个键（operate_computer / browser）创建的，存的是**旧清单快照**：
//    缺这两个新键、还残留三个已废弃键（history / provider_admin / users）。而 toPublicAccount 曾直接回放存储里的 permissions，
//    于是 UI 就照旧快照渲染——新键没勾、却和「恒为全开」自相矛盾（其实引擎/路由侧 admin 走 role 放行、能力本就有，纯是显示口径错）。
//    修＝toPublicAccount 对管理员一律返回 adminPermissions()（当前全量全开）、对普通用户返回 normalizePermissions(存储)（补缺键取默认、滤废弃键）。
//    这样「管理员恒为全开」对**任何时候**创建的 admin 都成立，日后再加新权限键管理员也自动就有、绝不再出现「某项没勾」。
//    （直接把一个「陈旧快照」管理员 / 普通用户喂给生产函数 toPublicAccount，断言它把公开视图补成当前清单·纯函数·不碰运行中产品）
test('安全·管理员恒为全开对陈旧存储也成立：toPublicAccount 把过期快照实时补成当前权威清单（管理员全 18 项开 / 普通用户补默认滤废弃键）', () => {
  // ① 陈旧 admin 快照：缺 operate_computer/browser、残留 history/provider_admin/users（正是用户那台机器 users.json 的真实形态）
  const staleAdmin = legacyAccount('admin');
  const pubAdmin = toPublicAccount(staleAdmin);
  // 管理员公开视图必须是当前权威清单**全部 18 项全开**（含刚加的 operate_computer/browser）——不许因存储快照过期而某项没勾
  for (const k of PERMISSION_KEYS) {
    assert.strictEqual(
      pubAdmin.permissions[k],
      true,
      `管理员的 ${k} 在公开视图里必须为 true（管理员恒为全开·绝不因存储是旧清单快照就某项没勾）`,
    );
  }
  // 且公开视图的权限键必须**恰好**是当前清单：不混入废弃键（history/provider_admin/users）、不漏键
  assert.deepStrictEqual(
    Object.keys(pubAdmin.permissions).sort(),
    [...PERMISSION_KEYS].sort(),
    '管理员公开视图的权限键必须恰好是当前权威清单——多出废弃键会在 UI 显示无意义开关、漏键会让某项没法显示',
  );

  // ② 陈旧普通用户快照：只存了旧清单一部分（缺 operate_computer/browser、残留废弃键 history、且 terminal 曾被显式授予）
  const staleUser = legacyAccount('user');
  const pubUser = toPublicAccount(staleUser);
  assert.deepStrictEqual(
    Object.keys(pubUser.permissions).sort(),
    [...PERMISSION_KEYS].sort(),
    '普通用户公开视图的权限键也必须恰好是当前权威清单（补齐缺键、滤掉废弃键）',
  );
  assert.strictEqual(pubUser.permissions.operate_computer, false, '缺失的新键 operate_computer 应补成默认 false（高危默认关）');
  assert.strictEqual(pubUser.permissions.browser, false, '缺失的新键 browser 应补成默认 false（高危默认关）');
  assert.strictEqual(
    pubUser.permissions.terminal,
    true,
    '存储里被显式授予为 true 的 terminal 必须原样保留（归一只补缺/滤废弃·绝不把已授予的权限抹掉）',
  );
  assert.strictEqual(
    'history' in pubUser.permissions,
    false,
    '已废弃键 history 绝不能出现在公开视图里（UI 不该再渲染它）',
  );
});

// —— 安全·权限「读时计算」只留一处（effectivePermissions）：UI / 登录响应 / 鉴权注入三条读取链口径必须完全一致 ——
//    上一条修了 toPublicAccount（用户管理页那条读取链）。但「读账户权限」其实有**四条**边界：
//      ① toPublicAccount（用户管理 UI）② toPublicUser（登录 / 「我是谁」/ 本地引导令牌响应→前端 auth.can）
//      ③ attachAuth（把权限注入请求上下文→requirePermission / 能力旗标真放行）④ /me 兜底。
//    若只修 ①、其余仍直接回放原始 acc.permissions，就还是「同一份数据各读各的」——正是这次 bug 的同类毛病：
//    一旦日后新增一个「默认开」的权限键，老账号在 UI 会显示「有」，而鉴权读原始快照（缺该键）却 403——界面与放行打架。
//    故把读时计算收成唯一口径 effectivePermissions，四条边界全走它（同一逻辑只留一处）。本测试两手都要：
//      A. 行为：effectivePermissions 与 toPublicUser 对陈旧 admin/user 快照，结论必须和 toPublicAccount 完全一致；
//      B. 接线（源码守卫）：attachAuth、toPublicUser 必须经 effectivePermissions 构造、绝不残留 `permissions: acc.permissions` /
//         `permissions: a.permissions` 这种直接回放——谁把某条读取链改回读原始快照，这条当场红（防某个边界悄悄回潮）。
test('安全·权限读时计算只留一处 effectivePermissions：UI/登录/鉴权三链对陈旧快照口径完全一致，且无任何边界直接回放原始 permissions', () => {
  // 同一份「陈旧 admin 快照」（缺 operate_computer/browser、残留废弃键），喂给三条读取链应得到**同一个**全开结果
  const staleAdmin = legacyAccount('admin');
  const wantAdmin = adminPermissions();
  assert.deepStrictEqual(effectivePermissions('admin', staleAdmin.permissions), wantAdmin, 'effectivePermissions(admin) 必须返回当前全量全开');
  assert.deepStrictEqual(toPublicUser(staleAdmin).permissions, wantAdmin, '登录/「我是谁」响应（toPublicUser）的管理员权限必须与 UI 一样全开——不许回放旧快照');
  assert.deepStrictEqual(toPublicAccount(staleAdmin).permissions, wantAdmin, 'toPublicAccount 与 toPublicUser 对同一管理员必须给出完全相同的全开结果');

  // 「陈旧普通用户快照」：缺一个**默认开**的键（skills，默认 true）、缺两个高危键、且显式授予过 terminal——三链结论也必须一致
  const staleUser = legacyAccount('user');
  const effUser = effectivePermissions('user', staleUser.permissions);
  assert.deepStrictEqual(toPublicUser(staleUser).permissions, effUser, '普通用户：toPublicUser 必须与 effectivePermissions 完全一致');
  assert.deepStrictEqual(toPublicAccount(staleUser).permissions, effUser, '普通用户：toPublicAccount 必须与 effectivePermissions 完全一致（三链同口径）');
  // 缺失的「默认开」键 skills 必须被补成 true（否则 UI 显示「有」而鉴权读原始快照会判「无」→界面与放行打架，正是要根除的）
  assert.strictEqual(effUser.skills, true, '缺失的「默认开」键 skills 必须按默认补成 true——让 UI 与鉴权两侧一致地拿到它');
  // 而缺失的高危键仍默认关（始终朝安全侧），显式授予过的 terminal 原样保留
  assert.strictEqual(effUser.operate_computer, false, '缺失的高危键 operate_computer 仍默认关（朝安全侧）');
  assert.strictEqual(effUser.browser, false, '缺失的高危键 browser 仍默认关（朝安全侧）');
  assert.strictEqual(effUser.terminal, true, '显式授予过的 terminal 必须原样保留');

  // —— 接线守卫：四条读取边界都必须经 effectivePermissions 构造、不得直接回放原始存储快照 ——
  const mwSrc = fs.readFileSync(new URL('../src/auth/middleware.ts', import.meta.url), 'utf8');
  assert.match(
    mwSrc,
    /permissions:\s*effectivePermissions\(acc\.role,\s*acc\.permissions\)/,
    'attachAuth（鉴权放行的权限源）必须经 effectivePermissions 构造——这是 requirePermission / 能力旗标真正读到的权限',
  );
  assert.doesNotMatch(
    mwSrc,
    /permissions:\s*acc\.permissions\b/,
    'attachAuth 绝不能再直接回放原始 acc.permissions（否则界面显示与实际放行会就「默认开的新键」打架）',
  );
  const svcSrc = fs.readFileSync(new URL('../src/auth/service.ts', import.meta.url), 'utf8');
  assert.match(
    svcSrc,
    /permissions:\s*effectivePermissions\(a\.role,\s*a\.permissions\)/,
    'toPublicUser（登录/「我是谁」响应）必须经 effectivePermissions 构造',
  );
  assert.doesNotMatch(
    svcSrc,
    /permissions:\s*a\.permissions\b/,
    'toPublicUser 绝不能再直接回放原始 a.permissions',
  );
  const accSrc = fs.readFileSync(new URL('../src/auth/accounts.ts', import.meta.url), 'utf8');
  assert.match(
    accSrc,
    /permissions:\s*effectivePermissions\(a\.role,\s*a\.permissions\)/,
    'toPublicAccount（用户管理 UI）必须经 effectivePermissions 构造',
  );
});

// —— 安全·run_command 确认卡片必须「看得见要批的命令」（篇18 §7.2 人在环上这一道闸的 UI 半边）——
//    引擎对有副作用的命令不自动执行、而是发 side.confirm{command,title,risk} 让用户确认；前端把它渲染成确认卡片。
//    这张卡是整个「操作电脑」能力里**最关键的安全检查点**：用户点「确认执行」＝授权 AI 真的去跑那条命令。
//    所以卡片**必须把真实命令原文摆出来给用户看**（而不是只甩个「确认？」的盲按钮）、并且**长命令要能完整折行显示、绝不被截断藏住**——
//    否则用户在看不全命令的情况下盲点确认，等于把安全闸形同虚设。还必须同时给「确认」和「取消」两个出口（能批也能拒）。
//    谁要是重构时把命令显示删了、改成盲确认、或给命令块加上 nowrap 截断，这条当场红。
//    （只读前端 .vue 源码比对·不碰运行中产品·零行为改——守的是「人在环上、且看得清才能批」这道终端安全闸的 UI 半边）
test('安全·run_command 确认卡片：必须把真实命令原文完整可见地摆给用户看（非盲确认）、可批可拒，长命令折行不截断', () => {
  const fe = readChatHomeSrc();
  // ① 卡片存在、且把真实命令原文 m.confirm.command 插值显示出来（不是只有标题/盲按钮）
  assert.ok(/v-if="m\.confirm"/.test(fe), 'ChatHome.vue 应有 `v-if="m.confirm"` 的确认卡片——找不到说明卡片被挪走/改名，本闸需同步');
  assert.ok(
    /\{\{\s*m\.confirm\.command\s*\|\|\s*m\.confirm\.human\s*\}\}/.test(fe),
    '确认卡片必须把要批的内容原文摆出来：run_command 显示命令原文 `m.confirm.command`、操作电脑显示人话动作 `m.confirm.human`（即 `{{ m.confirm.command || m.confirm.human }}`）——少了它就成了「不知道要批什么的盲确认」，安全闸形同虚设',
  );
  // ② 风险说明也要露出（让用户知道为什么要确认）
  assert.ok(/m\.confirm\.risk/.test(fe), '确认卡片应展示 `m.confirm.risk`（这条命令为什么需要确认的人话说明）');
  // ③ 同时给「确认」和「取消」两个出口——能批也能拒（绝不能只有确认、把用户逼到只能放行）
  assert.ok(/@click="confirmRun\(m\)"/.test(fe), '确认卡片应有「确认执行」按钮 → confirmRun(m)');
  assert.ok(/@click="cancelConfirm\(m\)"/.test(fe), '确认卡片应有「取消」按钮 → cancelConfirm(m)（用户必须能拒绝，不能只有放行一个出口）');
  // ④ 命令块必须折行完整显示、绝不被截断藏住——长命令（带长路径/多参数）要能整条看清才谈得上「知情确认」
  const mCss = /\.confirm-cmd\s*\{([^}]*)\}/.exec(fe);
  assert.ok(mCss, 'ChatHome.vue 应有 `.confirm-cmd { ... }` 样式（命令展示块）——找不到说明改了类名，本闸需同步');
  const cssBody = mCss![1];
  assert.ok(
    /white-space:\s*pre-wrap/.test(cssBody),
    '.confirm-cmd 必须 `white-space: pre-wrap`（长命令折行 + 保留原始空白）——否则长命令显示不全、用户看不清要批什么',
  );
  assert.ok(
    /word-break:\s*break-(all|word)/.test(cssBody),
    '.confirm-cmd 必须 `word-break: break-all/break-word`（长路径等无空格长串也要折行）——否则会撑出卡片、命令尾巴被藏住',
  );
  assert.ok(
    !/white-space:\s*nowrap/.test(cssBody),
    '.confirm-cmd 绝不能 `white-space: nowrap`（那会把长命令压成一行截断、藏住后半段）——用户必须看得见整条命令才能知情确认',
  );
});

test('共享模型·绝不泄露明文密钥：sharedWithMe 只给脱敏视图（hasKey 标记、无明文、无密文字段）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-secret-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-pro'], apiKey: 'SUPER-SECRET-KEY' });
    models.shareModels('wang', ['lisi']);
    const shared = models.sharedWithMe('lisi');
    assert.equal(shared.length, 1, 'lisi 应看到 1 个来源的共享');
    assert.equal(shared[0].from, 'wang', '来源是 wang');
    const sp = shared[0].providers[0];
    assert.equal(sp.hasKey, true, '脱敏视图标记 hasKey=true');
    assert.equal('apiKeyEncrypted' in sp, false, '脱敏视图绝不含密文字段');
    assert.equal(JSON.stringify(shared).includes('SUPER-SECRET-KEY'), false, 'sharedWithMe 序列化里绝不出现明文密钥');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('后端镜像·护栏：没分配工作区不落、非文档类不落、路径穿越被挡在工作区内', () => {
  // ① 没分配对话工作区（fsRoot 空）→ 绝不落盘（不污染无关目录）。
  assert.equal(mirrorBackendChatFileToWorkspace('', '纪要', 'docx', Buffer.from('x').toString('base64')), null, '无工作区 → 不落');
  assert.equal(mirrorBackendChatFileToWorkspace(undefined, '纪要', 'docx', 'eA==', ), null, 'fsRoot undefined → 不落');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-convmirror2-'));
  try {
    // ② 音频/图片等非文档类 → 绝不镜像（它们不是"能被接着加工的文稿"）。
    assert.equal(mirrorBackendChatFileToWorkspace(root, '语音', 'mp3', 'eA=='), null, 'mp3 不镜像');
    assert.equal(mirrorBackendChatFileToWorkspace(root, '海报', 'png', 'eA=='), null, 'png 不镜像');
    // ③ 空 b64 → 不落（没内容不写空文件）。
    assert.equal(mirrorBackendChatFileToWorkspace(root, '空的', 'docx', ''), null, '空内容 → 不落');
    // ④ 路径穿越：名字里带 ../ 只取纯文件名，绝不逃出工作区根；落点仍在 root 内。
    const dest = mirrorBackendChatFileToWorkspace(root, '../../偷跑.docx', 'docx', Buffer.from('y').toString('base64'));
    assert.ok(dest, '取纯文件名后仍应正常落一份');
    assert.equal(path.dirname(dest as string), root, '落点必须锚定在工作区根内，绝不因 ../ 逃逸到上级目录');
    assert.equal(path.basename(dest as string), '偷跑.docx', '只取纯文件名（../ 段被剥掉）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 源码门禁·豆包搜索「真接进对话」全链（用户 2026-07-08 增量3）——
//    需求：搜索引擎选项卡里的「豆包搜索」开关**在对话里真生效**——遇到需要查最新资料/实时信息，模型自动去火山方舟套餐的
//    豆包搜索（直连官方 web_search REST 端点）联网搜索、带回「标题+链接+摘要」。端点/鉴权/请求头均取自火山方舟官方开源实现，非臆造。
//    授权门与专业数据集同构（开关 + 套餐密钥两者都齐才暴露）；诚实红线：拿不到套餐密钥就不暴露该工具、绝不假装能用。
test('源码门禁·豆包搜索真接进对话全链（引擎 tool_doubao_search/doubao_search 授权门/官方 web_search 端点鉴权头 · 后端 buildHarnessContext 带 doubaoSearch）', () => {
  const rd = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // （2026-08-23 豆包/数据集族拆出 doubao.py——工具本体随迁，这里改引擎合并读（tools+拆出七家））
  const tools = readEngineToolsSrc().replace(/\r\n/g, '\n');
  // ① 专用工具 + TOOLS 注册 + 授权门（开关且拿到套餐密钥两者都真才暴露）。
  assert.ok(/def tool_doubao_search\(/.test(tools), '引擎必须有 tool_doubao_search（豆包搜索工具本体）');
  assert.ok(/"doubao_search":/.test(tools), 'TOOLS 里必须注册 doubao_search 工具');
  assert.ok(/"gated":\s*"doubao_search"/.test(tools), 'doubao_search 必须带 gated:"doubao_search" 授权标记（漏写＝无视开关永远暴露）');
  assert.ok(/g == "doubao_search"/.test(tools) && /_HARNESS_CTX\.get\("doubaoSearch"\)\s*and\s*_HARNESS_CTX\.get\("planKey"\)/.test(tools),
    '_gate_ok 里 doubao_search 必须「doubaoSearch 开 且 拿到 planKey」两者都真才暴露（没配密钥就如实不给）');
  // ② 官方直连 web_search 端点 + 官方鉴权头（取自火山方舟官方开源 mcp_server_askecho_search_infinity，非臆造）。
  assert.ok(/_DOUBAO_SEARCH_URL\s*=\s*"https:\/\/open\.feedcoopapi\.com\/search_api\/web_search"/.test(tools), '必须钉死豆包搜索官方 web_search 端点 URL');
  assert.ok(/X-Traffic-Tag/.test(tools) && /ark_mcp_server_web_search/.test(tools), '请求必须带官方 X-Traffic-Tag: ark_mcp_server_web_search');
  // ③ 后端 buildHarnessContext 已把 doubaoSearch 开关一并下发（与 proDataset 同一条上下文，见上条 pro_dataset 全链测试断言）。
  const er = rd('../src/core/engine-run.ts');
  assert.ok(/doubaoSearch/.test(er), 'engine-run buildHarnessContext 必须把 doubaoSearch 开关下发引擎（豆包搜索授权门据此放行）');
});

test('模块F·代登①(TokenStore)：issueImpersonation 寿命同普通登录(7 天)、verifyImpersonation 还原映射、代登令牌绝不当普通会话、吊销即失效', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-imp-tok-'));
  try {
    const tokens = new TokenStore(dir);
    const before = Date.now();
    const { token, expiresAt } = tokens.issueImpersonation('admin', 'bob');
    assert.ok(typeof token === 'string' && token.length >= 32, '签发代登令牌（明文 hex）');
    // 用户 2026-07-05：代登不再是「短效 1 小时」，改为与普通登录同寿命(7 天)+边用边续期，好与被代登用户长期并行、同时操作同一账号。
    const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
    assert.ok(expiresAt > before + SEVEN_DAYS - 5000 && expiresAt <= before + SEVEN_DAYS + 5000, '到期≈7 天（与普通登录同寿命，不再是 1 小时短效）');

    const imp = tokens.verifyImpersonation(token);
    assert.ok(imp, '代登令牌可被 verifyImpersonation 还原');
    assert.equal(imp!.admin, 'admin', '还原出发起管理员');
    assert.equal(imp!.target, 'bob', '还原出目标用户');

    // 红线：代登令牌绝不当普通会话放行（否则绕过 attachAuth 的「发起者仍是管理员」二次校验，直接拿目标身份）
    assert.equal(tokens.verifySession(token), null, '代登令牌走 verifySession → null（绝不当普通会话）');

    // 反向：普通会话令牌绝不被当代登令牌
    const sess = tokens.issueSession('alice');
    assert.equal(tokens.verifySession(sess), 'alice', '普通会话照常校验');
    assert.equal(tokens.verifyImpersonation(sess), null, '普通会话令牌走 verifyImpersonation → null（互不串味）');

    // 吊销即失效（退出代登销毁令牌）
    tokens.revokeSession(token);
    assert.equal(tokens.verifyImpersonation(token), null, '吊销后代登令牌立即失效');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模块F·代登②(attachAuth 唯一注入点)：代登令牌切到目标身份+impersonatedBy 留痕；发起者停用 或 目标停用 即失效（绝不静默回退成管理员）；静态令牌不受影响', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-imp-attach-'));
  try {
    const auth = new AuthService(dir, { publicMode: false });
    auth.init();
    auth.accounts.createUser({ username: 'bob', password: 'pw123456', role: 'user', permissions: { memory: true } });
    auth.accounts.createUser({ username: 'boss', password: 'pw123456', role: 'admin' });
    auth.accounts.createUser({ username: 'carol', password: 'pw123456', role: 'user' });
    const mw = attachAuth(auth);
    const reqWith = (tok?: string) => ({ header: (n: string) => (n.toLowerCase() === 'authorization' && tok ? `Bearer ${tok}` : undefined) });

    // ① admin 代登 bob → 切到 bob 身份（role/workspaceKey/权限全切到目标）、带 impersonatedBy=admin 留痕
    const t1 = auth.tokens.issueImpersonation('admin', 'bob').token;
    const r1 = mockRes(undefined);
    callMw(mw, reqWith(t1), r1);
    const a1 = authOf(r1)!;
    assert.ok(a1, '代登令牌注入了身份');
    assert.equal(a1.username, 'bob', '身份切到目标 bob');
    assert.equal(a1.role, 'user', 'role 取目标（普通用户）');
    assert.equal(a1.impersonatedBy, 'admin', 'impersonatedBy 记录真实管理员（留痕/红线据此）');
    assert.equal(a1.workspaceKey, 'bob', 'workspaceKey 切到目标（记忆/技能/知识库等自动跟随）');
    assert.equal(a1.permissions.memory, true, '权限取目标账户（bob 有 memory）');

    // ② 发起管理员被停用 → 代登立即失效（不注入任何身份，交 requireAuth 兜底 401；绝不静默回退成管理员）
    const t2 = auth.tokens.issueImpersonation('boss', 'bob').token;
    auth.accounts.updateUser('boss', { disabled: true });
    const r2 = mockRes(undefined);
    callMw(mw, reqWith(t2), r2);
    assert.equal(authOf(r2), null, '发起管理员被停用 → 代登失效（不注入任何身份）');

    // ③ 目标被停用 → 代登立即失效
    const t3 = auth.tokens.issueImpersonation('admin', 'carol').token;
    auth.accounts.updateUser('carol', { disabled: true });
    const r3 = mockRes(undefined);
    callMw(mw, reqWith(t3), r3);
    assert.equal(authOf(r3), null, '目标被停用 → 代登失效');

    // ④ 静态令牌（本地模式内置管理员）不受影响、绝不带 impersonatedBy（正常主体与代登主体严格区分）
    const r4 = mockRes(undefined);
    callMw(mw, reqWith(auth.tokens.getStaticToken()), r4);
    const a4 = authOf(r4)!;
    assert.equal(a4.username, 'admin', '静态令牌仍是内置管理员');
    assert.equal(a4.role, 'admin', '内置管理员 role=admin');
    assert.equal(a4.impersonatedBy, undefined, '正常主体绝不带 impersonatedBy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模块F·代登③(admin 路由·真跑整条链)：进入校验（非管理员/缺名/代登自己/不存在/代登管理员/已停用/套娃）+ 进入成功签发可还原令牌 + 退出销毁令牌', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-imp-route-'));
  try {
    const auth = new AuthService(dir, { publicMode: false });
    auth.init();
    auth.accounts.createUser({ username: 'bob', password: 'pw123456', role: 'user' });
    auth.accounts.createUser({ username: 'boss', password: 'pw123456', role: 'admin' });
    auth.accounts.createUser({ username: 'dis', password: 'pw123456', role: 'user' });
    auth.accounts.updateUser('dis', { disabled: true });
    const router = createAdminRouter(auth);
    const adminAuth = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };
    const userAuth = { username: 'bob', role: 'user', workspaceKey: 'bob', permissions: {} };
    const post = (body: unknown, auth_: unknown) => { const res = mockRes(auth_); runRoute(router, 'post', '/impersonate', { body }, res); return res; };

    // 非管理员 → requireAdmin 403（进入代登仅管理员可发起）
    assert.equal(post({ username: 'bob' }, userAuth).statusCode, 403, '普通用户发起代登 → 403');
    // 缺目标名 → 400
    assert.equal(post({}, adminAuth).statusCode, 400, '缺目标用户名 → 400');
    // 代登自己 → 400
    assert.equal(post({ username: 'admin' }, adminAuth).statusCode, 400, '不能代登自己 → 400');
    // 目标不存在 → 404
    assert.equal(post({ username: 'ghost' }, adminAuth).statusCode, 404, '目标不存在 → 404');
    // 红线：目标是管理员 → 403（只能代登普通用户，从根源杜绝借代登提权/横向移动）
    assert.equal(post({ username: 'boss' }, adminAuth).statusCode, 403, '不能代登其他管理员 → 403');
    // 目标已停用 → 400
    assert.equal(post({ username: 'dis' }, adminAuth).statusCode, 400, '目标已停用 → 400');
    // 防套娃：已在代登态再次发起 → 409。denyNesting 先于 requireAdmin，故「真实代登态」(被代登的普通用户 role=user)
    // 管理员代登普通用户后再次代登，返回 409，避免被权限中间件误报为 403。
    const nestRealRes = post({ username: 'bob' }, { username: 'bob', role: 'user', workspaceKey: 'bob', impersonatedBy: 'admin', permissions: {} });
    assert.equal(nestRealRes.statusCode, 409, '真实代登态（role=user）再次发起代登 → 409（防套娃断链）');
    // 纵深防御：即便身份被合成成 role=admin，只要带 impersonatedBy 仍先被 denyNesting 拦成 409（与角色无关）
    const nestAdminRes = post({ username: 'bob' }, { username: 'admin', role: 'admin', impersonatedBy: 'someoneElse', permissions: {} });
    assert.equal(nestAdminRes.statusCode, 409, '合成 role=admin 的代登态再次发起 → 仍 409（与角色无关·纵深防御）');

    // 进入成功 → 200，签发的令牌可被 verifyImpersonation 还原成 admin→bob
    const okRes = post({ username: 'bob' }, adminAuth);
    assert.equal(okRes.statusCode, 200, '代登普通用户 bob → 200');
    const okBody = okRes.body as { ok: boolean; token: string; target: { username: string }; expiresAt: number };
    assert.equal(okBody.ok, true, '返回 ok');
    assert.equal(okBody.target.username, 'bob', '回带目标脱敏信息');
    const back = auth.tokens.verifyImpersonation(okBody.token);
    assert.ok(back && back.admin === 'admin' && back.target === 'bob', '签发的令牌真能还原 admin→bob 映射');

    // 退出代登：不在代登态 → 400
    const exitNo = mockRes(adminAuth);
    runRoute(router, 'post', '/impersonate/exit', { header: () => undefined }, exitNo);
    assert.equal(exitNo.statusCode, 400, '不在代登态点退出 → 400');

    // 退出代登：处于代登态 + 持代登令牌 → 200，且该令牌被销毁（不能再用）
    const impAuth = { username: 'bob', role: 'user', workspaceKey: 'bob', impersonatedBy: 'admin', permissions: {} };
    const exitOk = mockRes(impAuth);
    runRoute(router, 'post', '/impersonate/exit', { header: (n: string) => (n.toLowerCase() === 'authorization' ? `Bearer ${okBody.token}` : undefined) }, exitOk);
    assert.equal(exitOk.statusCode, 200, '代登态退出 → 200');
    assert.equal(auth.tokens.verifyImpersonation(okBody.token), null, '退出后代登令牌被销毁（不可再用）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模块F·代登③补(C25·并发口径)：同一管理员令牌并发两次进入 → 都 200、两枚令牌各不相同各自可还原（防线必须在前端 store）', () => {
  // 为什么要把「两条都 200」钉死：这是**当前正确行为**，不是缺陷。denyNesting 只看请求里的 impersonatedBy，
  //   而管理员几乎同时点两次代登时，两条请求都还带着**管理员令牌**（前端此刻尚未切令牌）→ 两条都不在代登态、都合法。
  //   所以「代登切换竞态」的防线只能在前端：apps/frontend/src/stores/auth.ts 的 beginImpersonation 让 priorToken
  //   的暂存幂等（已在代登态就保留最初那份管理员令牌），对应用例 apps/frontend/test/impersonation.test.ts「代登②」。
  // 钉住它是为了防后人误以为「后端会拦并发」而把前端那道幂等当成多余删掉——删了管理员令牌就会被第二枚代登令牌盖掉。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-imp-race-'));
  try {
    const auth = new AuthService(dir, { publicMode: false });
    auth.init();
    auth.accounts.createUser({ username: 'alice', password: 'pw123456', role: 'user' });
    auth.accounts.createUser({ username: 'bob', password: 'pw123456', role: 'user' });
    const router = createAdminRouter(auth);
    const adminAuth = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };
    const post = (username: string) => {
      const res = mockRes(adminAuth);
      runRoute(router, 'post', '/impersonate', { body: { username } }, res);
      return res;
    };

    // 「并发」在这条同步路由链上的等价形态：前端还没切令牌时连着发两条，两条的 auth 主体都是纯管理员（无 impersonatedBy）。
    const r1 = post('alice');
    const r2 = post('bob');
    assert.equal(r1.statusCode, 200, '第一条进入 → 200');
    assert.equal(r2.statusCode, 200, '第二条（前端尚未切令牌，仍是管理员身份）→ 同样 200，后端不拦并发');
    const t1 = (r1.body as { token: string }).token;
    const t2 = (r2.body as { token: string }).token;
    assert.notEqual(t1, t2, '两次签发的代登令牌各不相同（各自独立会话，绝不复用同一枚）');
    const b1 = auth.tokens.verifyImpersonation(t1);
    const b2 = auth.tokens.verifyImpersonation(t2);
    assert.ok(b1 && b1.admin === 'admin' && b1.target === 'alice', '第一枚可还原 admin→alice');
    assert.ok(b2 && b2.admin === 'admin' && b2.target === 'bob', '第二枚可还原 admin→bob（两枚同时有效，互不作废）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模块F·代登④(红线守卫·单元)：denyWhenImpersonating 代登态 403/正常放行；auditImpersonation 只留痕、永远放行（绝不拦截）', () => {
  // denyWhenImpersonating：代登态 → 403（消息点明代登），且不放行到后续 handler
  const impRes = mockRes({ username: 'bob', role: 'user', impersonatedBy: 'admin', permissions: {} });
  const impNext = callMw(denyWhenImpersonating, {}, impRes);
  assert.equal(impRes.statusCode, 403, '代登态访问账户管理/改密码类端点 → 403');
  assert.match((impRes.body as { error: string }).error, /代登/, '错误信息点明「代登态禁止」');
  assert.equal(impNext, false, '已拦截 → 绝不放行到后续 handler');

  // 正常主体 → 放行、不改状态码
  const okRes = mockRes({ username: 'admin', role: 'admin', permissions: {} });
  const okNext = callMw(denyWhenImpersonating, {}, okRes);
  assert.equal(okNext, true, '非代登态 → 放行');
  assert.equal(okRes.statusCode, 200, '非代登态不改状态码');

  // auditImpersonation：只留痕、永远放行（不拦截任何请求）——覆盖 代登态写/读、非代登态写
  for (const c of [
    { auth: { username: 'bob', impersonatedBy: 'admin', permissions: {} }, method: 'POST' },
    { auth: { username: 'bob', impersonatedBy: 'admin', permissions: {} }, method: 'GET' },
    { auth: { username: 'admin', permissions: {} }, method: 'POST' },
  ]) {
    const res = mockRes(c.auth);
    const nexted = callMw(auditImpersonation, { method: c.method, path: '/x' }, res);
    assert.equal(nexted, true, `auditImpersonation 永远放行（${c.method}）`);
    assert.equal(res.statusCode, 200, 'auditImpersonation 绝不改状态码（只留痕不拦截）');
  }
});

// —— 一键恢复·applyZipToDirectory 安全闸真跑（用户 2026-08-15「备份后的文件怎么一键导入」）——
//    ①备份→改数据→恢复→逐字节还原（往返闭环）；②路径穿越/绝对路径条目整体中止、零改动；
//    ③野 zip（没有核心锚点文件）拒收；④排除目录（files/workspace/logs…）条目跳过不落盘；⑤CRC 撕裂包中止。
test('一键恢复：备份→恢复往返闭环 + 路径穿越/野包/排除目录安全闸', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fsx = await import('node:fs');
  const zlib = await import('node:zlib');
  const { zipDirectoryToChunks, applyZipToDirectory, readZipEntries, extractZipEntry } = await import('../src/core/zip.js');
  const root = fsx.mkdtempSync(path.join(os.tmpdir(), 'oa-restore-gate-'));
  try {
    // ①往返：造数据 → 备份 → 改坏 → 恢复 → 还原
    fsx.mkdirSync(path.join(root, 'memory'), { recursive: true });
    fsx.writeFileSync(path.join(root, 'models.json'), JSON.stringify({ users: { admin: { mark: '原始' } } }));
    fsx.writeFileSync(path.join(root, 'memory', 'store.json'), '原始记忆');
    const chunks: Buffer[] = [];
    await zipDirectoryToChunks(root, (b) => { chunks.push(b); });
    const backup = Buffer.concat(chunks);
    fsx.writeFileSync(path.join(root, 'models.json'), JSON.stringify({ users: { admin: { mark: '被改坏' } } }));
    fsx.unlinkSync(path.join(root, 'memory', 'store.json'));
    const r = await applyZipToDirectory(backup, root);
    assert.ok(r.applied >= 2, '两个文件都恢复了');
    assert.strictEqual(JSON.parse(fsx.readFileSync(path.join(root, 'models.json'), 'utf8')).users.admin.mark, '原始', 'models.json 还原');
    assert.strictEqual(fsx.readFileSync(path.join(root, 'memory', 'store.json'), 'utf8'), '原始记忆', 'memory/store.json 还原（含子目录）');

    // ②路径穿越：手工造一个带 ../evil 条目的包 → 整体中止、零改动
    const evil = makeZip([['../evil.txt', Buffer.from('x')], ['models.json', Buffer.from('{}')]]);
    await assert.rejects(() => applyZipToDirectory(evil, root), /不安全的路径|核心数据文件/);
    assert.ok(!fsx.existsSync(path.join(root, '..', 'evil.txt')), '穿越目标绝不落盘');

    // ③野 zip：没有核心锚点文件 → 拒收
    const wild = makeZip([['随便.txt', Buffer.from('hello')]]);
    await assert.rejects(() => applyZipToDirectory(wild, root), /不是 OwlAgent 的备份/);

    // ④排除目录：含 files/workspace/logs 条目 → 跳过、绝不落盘
    const withExcluded = makeZip([
      ['models.json', Buffer.from('{}')],
      ['files/media/evil.png', Buffer.from('x')],
      ['workspace/proj/a.js', Buffer.from('x')],
      ['logs/app.log', Buffer.from('x')],
    ]);
    const r4 = await applyZipToDirectory(withExcluded, root);
    assert.strictEqual(r4.applied, 1, '只恢复核心文件');
    assert.ok(!fsx.existsSync(path.join(root, 'files', 'media', 'evil.png')), 'files/ 绝不落盘');
    assert.ok(!fsx.existsSync(path.join(root, 'workspace', 'proj', 'a.js')), 'workspace/ 绝不落盘');
    assert.ok(!fsx.existsSync(path.join(root, 'logs', 'app.log')), 'logs/ 绝不落盘');

    // ⑤CRC 撕裂：改坏 models.json 条目**数据区**的一个字节 → 校验不过、零改动
    //    （别改包尾——目录记录里有无关字段，翻个字节包依然合法、恢复照常成功，测不出撕裂。）
    const torn = Buffer.from(backup);
    const tornEnt = readZipEntries(torn).find((e) => e.name === 'models.json')!;
    torn[tornEnt.dataStart + 2] ^= 0xff;
    const before = fsx.readFileSync(path.join(root, 'models.json'), 'utf8');
    await assert.rejects(() => applyZipToDirectory(torn, root), /校验不过|损坏|找不到|不安全|备份/);
    assert.strictEqual(fsx.readFileSync(path.join(root, 'models.json'), 'utf8'), before, '校验失败时数据零改动');

    // 附：readZipEntries/extractZipEntry 基本可用性（正常包能列能解）
    const es = readZipEntries(backup);
    const ent = es.find((e) => e.name === 'models.json');
    assert.ok(ent && extractZipEntry(backup, ent).length > 0, '能列出并解出条目');
    void zlib; // 造包辅助用到 zlib，占位引用
  } finally {
    fsx.rmSync(root, { recursive: true, force: true });
    try {
      fsx.rmSync(path.join(os.tmpdir(), 'evil.txt'), { force: true });
    } catch { /* ignore */ }
  }

  /** 手工造最小 zip（STORED）——供穿越/野包/排除目录用例精确控制条目名。 */
  function makeZip(items: Array<[string, Buffer]>): Buffer {
    const parts: Buffer[] = [];
    const central: Array<{ name: string; crc: number; size: number; off: number }> = [];
    let off = 0;
    for (const [name, data] of items) {
      const nb = Buffer.from(name, 'utf8');
      const crc = zlib.crc32(data) >>> 0;
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(0x0800, 6);
      h.writeUInt16LE(0, 8);
      h.writeUInt16LE(0, 10);
      h.writeUInt16LE(0x21, 12);
      h.writeUInt32LE(crc, 14);
      h.writeUInt32LE(data.length, 18);
      h.writeUInt32LE(data.length, 22);
      h.writeUInt16LE(nb.length, 26);
      central.push({ name, crc, size: data.length, off });
      parts.push(h, nb, data);
      off += 30 + nb.length + data.length;
    }
    const cdStart = off;
    for (const c of central) {
      const nb = Buffer.from(c.name, 'utf8');
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt16LE(0, 10);
      cd.writeUInt16LE(0, 12);
      cd.writeUInt16LE(0x21, 14);
      cd.writeUInt32LE(c.crc, 16);
      cd.writeUInt32LE(c.size, 20);
      cd.writeUInt32LE(c.size, 24);
      cd.writeUInt16LE(nb.length, 28);
      cd.writeUInt32LE(c.off, 42);
      parts.push(cd, nb);
      off += 46 + nb.length;
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(off - cdStart, 12);
    eocd.writeUInt32LE(cdStart, 16);
    parts.push(eocd);
    return Buffer.concat(parts);
  }
});

test('模块F·代登⑤(接线门禁·源码守卫)：唯一注入点切身份、全局审计闸顺序、账户安全代登态拒绝、admin 路由红线、令牌互不串味——都在源码里钉死，防回归', () => {
  const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

  // users 路由：账户管理整条挂 denyWhenImpersonating（在 requireAdmin 之前）——代登态绝不能动账户安全
  const usersSrc = read('../src/users/routes.ts');
  assert.match(usersSrc, /denyWhenImpersonating/, 'users 路由引入代登拒绝守卫');
  assert.match(usersSrc, /requireAuth,\s*denyWhenImpersonating,\s*requireAdmin/, '账户管理链：requireAuth → denyWhenImpersonating → requireAdmin');

  // bootstrap：attachAuth（唯一注入点）后紧接全局审计闸 auditImpersonation；并挂载 /api/admin 代登路由
  const bootSrc = read('../src/server/bootstrap.ts');
  const idxAttach = bootSrc.indexOf('app.use(attachAuth(');
  const idxAudit = bootSrc.indexOf('app.use(auditImpersonation)');
  assert.ok(idxAttach > 0 && idxAudit > idxAttach, '全局审计闸 auditImpersonation 必须挂在 attachAuth 之后（代登态写操作全覆盖）');
  assert.match(bootSrc, /app\.use\('\/api\/admin',\s*lazyRouter\(async \(\) => \(await import\('\.\.\/admin\/routes\.js'\)\)\.createAdminRouter\(auth,\s*roots\.appDataRoot\)\)\)/, '挂载 /api/admin 代登路由（2026-08-15 起随路传数据根，供「一键备份」打包）');

  // admin 路由：进入/退出强制留痕 + 只能代登普通用户（目标是管理员 → 403）
  const adminSrc = read('../src/admin/routes.ts');
  assert.match(adminSrc, /代登·进入/, '进入代登强制留痕');
  assert.match(adminSrc, /代登·退出/, '退出代登强制留痕');
  assert.match(adminSrc, /acc\.role === 'admin'/, '红线：目标是管理员则拒绝（只能代登普通用户）');
  // 防套娃守卫 denyNesting 必须先于 requireAdmin（与 users 路由同款口径）：代登态再次发起得明确 409，而非被 requireAdmin 误报 403
  assert.match(adminSrc, /requireAuth,\s*denyNesting,\s*requireAdmin/, '进入代登链：requireAuth → denyNesting → requireAdmin（防套娃先行）');
  assert.match(adminSrc, /已在代登态/, 'denyNesting 给出明确的「已在代登态」409 信号');

  // tokens：代登令牌绝不当普通会话放行（verifySession 排除 impersonatedBy）
  assert.match(read('../src/auth/tokens.ts'), /!x\.impersonatedBy/, 'verifySession 排除代登令牌（!x.impersonatedBy）');

  // middleware：唯一注入点识别代登令牌 + 二次校验「发起者仍是管理员」才切身份
  const mwSrc = read('../src/auth/middleware.ts');
  assert.match(mwSrc, /verifyImpersonation/, 'attachAuth 识别代登令牌');
  assert.match(mwSrc, /adminAcc\.role === 'admin'/, '二次校验：发起者仍是管理员才切身份（降权/停用后令牌立即失效）');
});

// —— 会话检索·接线门禁（源码守卫）：GET /conversations/search 必须 requireAuth + requirePermission('chat')、
//    按 a.workspaceKey（当前角色工作区）隔离、且注册在 :id 参数路由之前——谁把鉴权/隔离改松、或让 "search"
//    被 :id 吞掉，跑一次 npm test 立刻红。（只读源码套断言，不碰运行中产品、零行为改。）——
test('会话检索·接线门禁：/conversations/search 带鉴权 + chat 权限、按 workspaceKey 隔离、先于 :id 注册', () => {
  const src = readChatFamilySrc();
  const idx = src.indexOf("r.get('/conversations/search'");
  assert.ok(idx >= 0, '应能在 routes.ts 找到 GET /conversations/search 的注册');
  const block = src.slice(idx, idx + 600);
  assert.ok(/requireAuth/.test(block), '/conversations/search 必须挂 requireAuth（未登录不得搜历史会话）');
  assert.ok(/requirePermission\(\s*['"]chat['"]\s*\)/.test(block), "/conversations/search 必须要 chat 权限");
  assert.ok(/a\.workspaceKey/.test(block), '/conversations/search 必须按 a.workspaceKey 隔离（绝不跨角色/跨用户串会话）');
  // 参数路由 :id 只有 PUT，但仍守住顺序：search 须先注册，防日后新增 GET :id 把 "search" 当成 id 吞掉。
  const idSearch = src.indexOf("'/conversations/search'");
  const idParam = src.indexOf("'/conversations/:id'");
  assert.ok(idSearch >= 0 && idParam >= 0 && idSearch < idParam, 'search 路由须在 :id 参数路由之前注册');
});

// —— 媒体下载安全闸·攻击样本（08#28 铁律·下载三道闸：白名单 + 属主 + 机密黑名单）——
//    生成图/文档/音视频经同源 /api/media 托管；此前是「裸 express.static」全目录托管——公开/云端多用户下
//    任何人只要知道 URL 即可下别人角色目录的产物（越权），且 transcripts(可能含聊天逐字稿)/scratch/.name 旁车
//    也一并被托管。安全闸把三道关钉死：① 只放媒体四类白名单；② 公开模式按角色目录隔离(越权403/未登录401)；
//    ③ 机密黑名单(点文件/.name)。本地模式只做①③、对合法媒体零回归。以下是攻击样本（改坏即红）。
test('媒体下载安全闸·三道闸：白名单挡内部文件 + 公开模式属主隔离(越权403/未登录401) + 本地零回归 + 目录穿越403（08#28）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-guard-'));
  try {
    const media = new MediaStore(root);

    // 极简 AuthService 桩：只喂安全闸真正用到的四件事（校验会话/代登令牌、查账户、可用性）；
    //   MediaStore 用真件（userSeg 是真实落盘口径，属主比对必须用真的）。
    type Acc = { role: 'admin' | 'user'; profileDir: string; disabled?: boolean };
    const accounts = new Map<string, Acc>([
      ['alice', { role: 'user', profileDir: 'alice' }],
      ['bob', { role: 'user', profileDir: 'bob' }],
      ['carol', { role: 'user', profileDir: 'carol', disabled: true }],
      ['admin', { role: 'admin', profileDir: 'default' }],
    ]);
    const sessions = new Map<string, string>([
      ['tok-alice', 'alice'],
      ['tok-bob', 'bob'],
      ['tok-carol', 'carol'],
      ['tok-admin', 'admin'],
    ]);
    const imps = new Map<string, { admin: string; target: string; expiresAt: number }>([
      ['tok-imp', { admin: 'admin', target: 'alice', expiresAt: Date.now() + 3600_000 }],
    ]);
    const mkAuth = (publicMode: boolean) =>
      ({
        publicMode,
        tokens: {
          verifySession: (t: string) => sessions.get(t) ?? null,
          verifyImpersonation: (t: string) => imps.get(t) ?? null,
        },
        accounts: { findByUsername: (u: string) => accounts.get(u) },
        isUsable: (a: Acc | undefined) => !!a && !a.disabled,
      }) as unknown as AuthService;

    // 跑一次安全闸，回报 { status, passed, disposition }（passed=放行到 express.static）。
    const run = (
      auth: AuthService,
      url: string,
      opts: { cookie?: string; headerAuth?: Acc } = {},
    ): { status: number; passed: boolean; disposition?: string } => {
      const guard = createMediaGuard(auth, media);
      const req: any = {
        originalUrl: url,
        url: url.replace(/^\/api\/media/, '') || '/',
        headers: opts.cookie ? { cookie: opts.cookie } : {},
      };
      let status = 0;
      let passed = false;
      let disposition: string | undefined;
      const res: any = {
        locals: opts.headerAuth ? { auth: opts.headerAuth } : {},
        status(c: number) {
          status = c;
          return this;
        },
        setHeader(name: string, value: unknown) {
          if (name.toLowerCase() === 'content-disposition') disposition = String(value);
          return this;
        },
        end() {
          return this;
        },
        json() {
          return this;
        },
      };
      guard(req, res, () => {
        passed = true;
      });
      return { status, passed, disposition };
    };

    const L = mkAuth(false); // 本地模式
    const P = mkAuth(true); // 公开/云端模式

    // ① 本地模式：合法媒体四类全放行（零回归）。
    for (const u of [
      '/api/media/alice/images/pic.png',
      '/api/media/alice/files/report.docx',
      '/api/media/alice/audio/a.mp3',
      '/api/media/alice/video/v.mp4',
    ]) {
      const r = run(L, u);
      assert.ok(r.passed && r.status === 0, `本地模式合法媒体必须放行（零回归）：${u}`);
    }
    // ①b Office 文档直接下载：对话/外部通道共用此头；PDF、图片和音视频仍按原方式内联打开。
    for (const ext of ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']) {
      const r = run(L, `/api/media/alice/files/report.${ext}`);
      assert.ok(r.passed, `Office 文件必须先过既有安全闸：${ext}`);
      assert.equal(r.disposition, 'attachment', `Office 文件必须强制附件下载：${ext}`);
    }
    for (const u of [
      '/api/media/alice/images/pic.png',
      '/api/media/alice/audio/a.mp3',
      '/api/media/alice/video/v.mp4',
      '/api/media/alice/recordings/r.webm',
      '/api/media/alice/files/report.pdf',
    ]) {
      const r = run(L, u);
      assert.ok(r.passed, `非 Office 媒体仍放行：${u}`);
      assert.equal(r.disposition, undefined, `非 Office 媒体不得新加强制下载头：${u}`);
    }

    // ② 白名单：服务端内部文件/非媒体子目录一律 404（本地也拦）。
    for (const u of [
      '/api/media/alice/transcripts/k/seg_0001.txt', // 转写缓存(可能含逐字稿)——4 段不匹配白名单形态
      '/api/media/alice/scratch/tmp.wav', // 临时 WAV
      '/api/media/alice/files/report.docx.name', // 旁车真实文件名
      '/api/media/alice/files/.env', // 点文件（机密黑名单）
      '/api/media/alice/images/.token', // 点文件
    ]) {
      const r = run(L, u);
      assert.ok(!r.passed && r.status === 404, `内部/机密文件必须 404：${u}（实测 ${r.status}/passed=${r.passed}）`);
    }

    // ③ 目录穿越：解码后含 .. → 403（本地也拦）。
    for (const u of ['/api/media/alice/images/..%2F..%2F.token', '/api/media/alice/images/%2e%2e/x.png']) {
      const r = run(L, u);
      assert.ok(!r.passed && r.status === 403, `目录穿越必须 403：${u}（实测 ${r.status}）`);
    }

    // ④ 公开模式·未登录：合法媒体也要 401（裸奔时代终结）。
    {
      const r = run(P, '/api/media/alice/images/pic.png');
      assert.ok(!r.passed && r.status === 401, `公开模式未登录必须 401（实测 ${r.status}）`);
    }
    // ⑤ 公开模式·属主：cookie 认自己目录放行、越权他人 403。
    {
      const own = run(P, '/api/media/alice/images/pic.png', { cookie: `${MEDIA_SESSION_COOKIE}=tok-alice` });
      assert.ok(own.passed, '公开模式：本人 cookie 取自己目录必须放行');
      const cross = run(P, '/api/media/alice/images/pic.png', { cookie: `${MEDIA_SESSION_COOKIE}=tok-bob` });
      assert.ok(!cross.passed && cross.status === 403, `公开模式：越权取他人目录必须 403（实测 ${cross.status}）`);
    }
    // ⑥ 公开模式·管理员：放行任何用户目录（客服/运维查看）。
    {
      const r = run(P, '/api/media/alice/images/pic.png', { cookie: `${MEDIA_SESSION_COOKIE}=tok-admin` });
      assert.ok(r.passed, '公开模式：管理员 cookie 应放行任何目录');
    }
    // ⑦ 公开模式·鉴权头(fetch)：属主同样生效，越权 403。
    {
      const own = run(P, '/api/media/alice/images/pic.png', { headerAuth: { role: 'user', profileDir: 'alice' } });
      assert.ok(own.passed, '公开模式：Authorization 头本人放行');
      const cross = run(P, '/api/media/alice/images/pic.png', { headerAuth: { role: 'user', profileDir: 'bob' } });
      assert.ok(!cross.passed && cross.status === 403, '公开模式：Authorization 头越权 403');
    }
    // ⑧ 公开模式·代登：以目标身份取目标目录放行、取他人 403。
    {
      const own = run(P, '/api/media/alice/images/pic.png', { cookie: `${MEDIA_SESSION_COOKIE}=tok-imp` });
      assert.ok(own.passed, '公开模式：代登(目标 alice) 取 alice 目录放行');
      const cross = run(P, '/api/media/bob/images/pic.png', { cookie: `${MEDIA_SESSION_COOKIE}=tok-imp` });
      assert.ok(!cross.passed && cross.status === 403, '公开模式：代登(目标 alice) 取 bob 目录 403');
    }
    // ⑨ 公开模式·停用账户 / 未知令牌 → 401。
    {
      const disabled = run(P, '/api/media/carol/images/pic.png', { cookie: `${MEDIA_SESSION_COOKIE}=tok-carol` });
      assert.ok(!disabled.passed && disabled.status === 401, '公开模式：停用账户令牌必须 401');
      const unknown = run(P, '/api/media/alice/images/pic.png', { cookie: `${MEDIA_SESSION_COOKIE}=tok-nope` });
      assert.ok(!unknown.passed && unknown.status === 401, '公开模式：未知令牌必须 401');
    }
    // ⑩ 白名单先于属主：已登录本人取自己目录下的 transcripts 仍 404（内部文件绝不外发，哪怕属主本人）。
    {
      const r = run(P, '/api/media/alice/transcripts/k/x.txt', { cookie: `${MEDIA_SESSION_COOKIE}=tok-alice` });
      assert.ok(!r.passed && r.status === 404, `白名单先判：本人取自己 transcripts 也必须 404（实测 ${r.status}）`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 云端「上传文件夹」暂存区（用户 2026-07-13：域名访问用户没有本机选择框，只能上传自己电脑的资料再整理）——
//   安全红线（08 篇「绝不外泄服务端文件系统」）：用户只给文件 + 相对路径、永不给服务器路径；相对路径逐段净化拒 `..`；
//   stagingId 必是严格 uuid；属主天然隔离（路径里的用户段来自请求者自己的 profileDir）；三重配额防撑爆磁盘；超时清理。
test('上传暂存区·安全门禁：相对路径穿越拒 / 绝对路径中和 / uuid 校验 / 属主隔离 / 写入用量 / 超时清理', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-staging-'));
  try {
    const store = new UploadStagingStore(tmp);
    const stageRootWithSep = path.join(tmp, 'uploads-staging') + path.sep;
    const { stagingId } = store.begin('alice');
    // begin 返回的必是 randomUUID 生成的严格 uuid（据此杜绝任何目录穿越）
    assert.match(stagingId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'begin 返回严格 uuid');
    const src = store.resolveSrc('alice', stagingId);
    const work = store.resolveWork('alice', stagingId);
    assert.ok(src && src.startsWith(stageRootWithSep), 'src 落在暂存根内');
    assert.ok(work && work.startsWith(stageRootWithSep), 'work 落在暂存根内');

    const mk = (s: string): Readable => Readable.from(Buffer.from(s));

    // 正常写入 + 用量计数 + 真落盘保留文件夹层级
    await store.writeFile('alice', stagingId, 'docs/a.txt', mk('hello'));
    const st1 = store.stats('alice', stagingId);
    assert.equal(st1?.files, 1, '写 1 个文件后计 1');
    assert.equal(st1?.bytes, 5, '字节数 = 内容长度');
    assert.ok(fs.existsSync(path.join(src!, 'docs', 'a.txt')), '文件真落在 src/docs/a.txt（保留层级）');

    // 相对路径穿越一律拒：正斜杠 `..` / Windows 反斜杠 / 深层混合
    await assert.rejects(() => store.writeFile('alice', stagingId, '../evil.txt', mk('x')), /不合法/, '../ 穿越必拒');
    await assert.rejects(() => store.writeFile('alice', stagingId, '..\\..\\evil.txt', mk('x')), /不合法/, '反斜杠穿越必拒');
    await assert.rejects(() => store.writeFile('alice', stagingId, 'a/b/../../../etc/passwd', mk('x')), /不合法/, '混合穿越必拒');
    // 穿越被拒的文件绝不计数、绝不留残
    assert.equal(store.stats('alice', stagingId)?.files, 1, '被拒的穿越文件不计数');

    // 绝对路径被中和成「暂存区内相对路径」（前导空段丢弃）：落进 src/etc/passwd，绝不越界写真实系统路径
    await store.writeFile('alice', stagingId, '/etc/passwd', mk('zz'));
    assert.ok(fs.existsSync(path.join(src!, 'etc', 'passwd')), '绝对路径被中和落进 src/etc/passwd（不越界）');

    // 非法 / 伪造 stagingId：resolveSrc / stats 都拒；writeFile 抛「不存在」
    assert.equal(store.resolveSrc('alice', 'not-a-uuid'), null, '非 uuid 的 stagingId resolveSrc=null');
    assert.equal(store.resolveSrc('alice', '../../etc'), null, '带穿越的 stagingId resolveSrc=null');
    assert.equal(store.stats('alice', 'not-a-uuid'), null, '非 uuid 的 stagingId stats=null');
    await assert.rejects(() => store.writeFile('alice', 'not-a-uuid', 'a.txt', mk('x')), /不存在|过期/, '非 uuid 写入必拒');

    // 属主隔离：bob 拿 alice 的 stagingId 什么也读不到（用户段不同、目录压根不存在）
    assert.equal(store.resolveSrc('bob', stagingId), null, 'bob 读不到 alice 的暂存区（属主隔离）');
    assert.equal(store.stats('bob', stagingId), null, 'bob 查不到 alice 的用量');

    // 超时清理：默认大 TTL 不误删新暂存区；force sweep（ttl<0）真删、释放磁盘
    assert.equal(store.sweep(), 0, '默认 24h TTL 不误删刚建的暂存区');
    assert.ok(store.resolveSrc('alice', stagingId) != null, 'sweep 前暂存区仍在');
    assert.ok(store.sweep(-1) >= 1, 'force sweep 至少清掉 1 个');
    assert.equal(store.resolveSrc('alice', stagingId), null, 'sweep 后暂存区已删除');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 云端 kbcompile 上传链路「正路 + 反例」：只认 stagingId，dir/sourceDir 一律用服务端暂存区路径生成，
//   **绝不采信客户端塞进来的任何服务器路径**（从根上杜绝「借汇编读走服务器上任意文件夹」的越权）。
test('云端 kbcompile·上传正路：只认 stagingId，dir/sourceDir 全取服务端暂存区，客户端给的服务器路径一律无视；过期/空/越权一律 400 不 start', async () => {
  const savedPub = process.env.OWLAGENT_PUBLIC_MODE;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-kbcloud-'));
  try {
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    const staging = new UploadStagingStore(tmp);
    // 先真上传一个文件进 bob 的暂存区（模拟前端串行上传）
    const { stagingId } = staging.begin('u-bob');
    await staging.writeFile('u-bob', stagingId, 'notes/plan.md', Readable.from(Buffer.from('# 客户资料\n手机号优先')));
    const srcRoot = staging.resolveSrc('u-bob', stagingId)!;
    const workRoot = staging.resolveWork('u-bob', stagingId)!;

    let started = 0;
    let capturedOwner = '';
    let capturedInput: Record<string, unknown> = {};
    const kbMgr = {
      start: (_u: string, _w: string, owner: string, input: Record<string, unknown>) => {
        started += 1;
        capturedOwner = owner;
        capturedInput = input;
        return { id: 'k-cloud-1' };
      },
    } as never;
    const post = lastHandlerFor(createKbCompileRouter(kbMgr, staging), 'post', '/');
    const auth = { username: 'bob', role: 'user', workspaceKey: 'w', profileDir: 'u-bob', permissions: {} };

    // 正路：客户端**故意**塞进恶意服务器路径 dir/sourceDir——服务端必须无视、改用暂存区路径
    const res = mockRes(auth);
    await callHandler(
      post,
      { body: { stagingId, dir: 'C:\\Windows\\System32', sourceDir: '/etc', kbType: '销售', targetWords: 120000, title: '我的客户库' } },
      res,
    );
    assert.equal(started, 1, '带合法 stagingId + 有文件 → 真 start');
    assert.ok((res.body as { ok?: boolean }).ok, '返回 ok + task');
    assert.equal(capturedOwner, 'u-bob', 'owner = 请求者自己的 profileDir');
    assert.equal(capturedInput.dir, workRoot, 'dir 用服务端暂存区 work，绝不采信客户端 dir');
    assert.equal(capturedInput.sourceDir, srcRoot, 'sourceDir 用服务端暂存区 src，绝不采信客户端 sourceDir');
    assert.ok(!String(capturedInput.dir).includes('System32'), 'dir 里绝不含客户端给的 System32');
    assert.notEqual(capturedInput.sourceDir, '/etc', 'sourceDir 绝不是客户端给的 /etc');
    assert.equal(capturedInput.origin, 'folder-kb', 'origin 固定 folder-kb');
    assert.equal(capturedInput.kbType, '销售', '业务字段 kbType 透传');
    assert.equal(capturedInput.targetWords, 120000, '业务字段 targetWords 透传');
    assert.equal(capturedInput.title, '我的客户库', '业务字段 title 透传');

    // 反例①：合法 uuid 但从没建过（过期/伪造）→ 400，绝不 start
    const res2 = mockRes(auth);
    await callHandler(post, { body: { stagingId: '00000000-0000-4000-8000-000000000000' } }, res2);
    assert.equal(res2.statusCode, 400, '过期/伪造 stagingId → 400');
    assert.equal(started, 1, '反例①绝不新增 start');

    // 反例②：合法 stagingId 但一个文件都没上传 → 400「还没收到任何文件」，绝不 start
    const empty = staging.begin('u-bob');
    const res3 = mockRes(auth);
    await callHandler(post, { body: { stagingId: empty.stagingId } }, res3);
    assert.equal(res3.statusCode, 400, '空暂存区 → 400');
    assert.match(String((res3.body as { error?: string }).error), /还没收到|上传/, '提示先上传文件');
    assert.equal(started, 1, '反例②绝不新增 start');

    // 反例③：属主隔离——eve 拿 bob 的 stagingId → resolveSrc=null → 400，绝不 start、绝不读到 bob 的暂存区
    const authEve = { username: 'eve', role: 'user', workspaceKey: 'w2', profileDir: 'u-eve', permissions: {} };
    const res4 = mockRes(authEve);
    await callHandler(post, { body: { stagingId } }, res4);
    assert.equal(res4.statusCode, 400, '越权用别人的 stagingId → 400');
    assert.equal(started, 1, '反例③绝不新增 start');

    // 反例④：公开模式但根本没带 stagingId → 400「请先上传」，绝不 start（与既有拒读闸一致）
    const res5 = mockRes(auth);
    await callHandler(post, { body: { dir: 'C:\\Users\\x' } }, res5);
    assert.equal(res5.statusCode, 400, '没带 stagingId → 400');
    assert.equal(started, 1, '反例④绝不新增 start');
  } finally {
    if (savedPub === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = savedPub;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// —— 我的交付物「删除」+ 对话删除清文件（用户②）：把「删除」能力钉在最小安全面 ——
//    deleteByUrl 只删属于自己的、精确 URL 指向的单个文件（安全同 resolveByUrl 三关），越权/穿越/旁车一律拒；幂等。
test('MediaStore.deleteByUrl：删自己的文件连旁车一并清、幂等；越权/穿越/.name/非媒体 URL 一律拒', () => {
  delete process.env.OWLAGENT_FILES_ROOT; // 用 appDataRoot/files 作根，结果可预期
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-del-'));
  try {
    const store = new MediaStore(appRoot);
    // 落一份带「真实文件名」旁车的文档产物
    const b64 = Buffer.from('hello-doc').toString('base64');
    const url = store.saveFileB64('u-me', b64, 'docx', undefined, '季度报告');
    assert.match(url, /^\/api\/media\/u-me\/files\/.+\.docx$/);
    const disk = store.resolveUrlToPath(url)!;
    assert.ok(disk && fs.existsSync(disk), '产物应已落盘');
    assert.ok(fs.existsSync(disk + '.name'), '旁车「真实文件名」应已写');

    // 别人不能删我的：profileDir 不同 → ok:false，文件纹丝不动
    const other = store.deleteByUrl('u-other', url);
    assert.equal(other.ok, false, '越权删他人文件必须 ok:false');
    assert.ok(fs.existsSync(disk), '越权尝试后文件必须仍在');

    // 本人删：主件 + 旁车都清掉
    const r1 = store.deleteByUrl('u-me', url);
    assert.deepEqual(r1, { ok: true, deleted: true }, '本人删应 ok+deleted');
    assert.ok(!fs.existsSync(disk), '主件应已删');
    assert.ok(!fs.existsSync(disk + '.name'), '旁车应一并删（不留孤儿）');

    // 幂等：再删一次，文件已不在 → ok:true, deleted:false（绝不报错）
    const r2 = store.deleteByUrl('u-me', url);
    assert.deepEqual(r2, { ok: true, deleted: false }, '再删已不在的文件应幂等成功、deleted:false');

    // 目录穿越 / 旁车 / 非媒体 URL 一律拒（ok:false）
    assert.equal(store.deleteByUrl('u-me', '/api/media/u-me/files/..%2f..%2foutside.docx').ok, false, '穿越 URL 必拒');
    assert.equal(store.deleteByUrl('u-me', '/api/media/u-me/files/x.docx.name').ok, false, '.name 旁车不可被当产物删');
    assert.equal(store.deleteByUrl('u-me', '/api/media/u-me/secrets/x.docx').ok, false, '非白名单类型段必拒');
    assert.equal(store.deleteByUrl('u-me', '/etc/passwd').ok, false, '非 /api/media 的 URL 必拒');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 路径安全：工程 id 只认本方生成口径字符，路径穿越/异常 id 一律拒（打不开·删不掉·存不进，绝不落盘到别处）——
test('视频创作台·工程存档：路径穿越 id 一律拒（get→null / remove→false / save→not_found，绝不越出属主目录）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-studioproj-id-'));
  try {
    const store = new StudioProjectStore(root);
    for (const evil of ['../x', '..\\x', 'a/b', 'a.json', '带中文', 'x'.repeat(65)]) {
      assert.equal(store.get('u1', evil), null, `恶意 id「${evil}」打不开（get→null）`);
      assert.equal(store.remove('u1', evil), false, `恶意 id「${evil}」删不掉（remove→false）`);
      assert.throws(
        () => store.save('u1', evil, { name: 'x' }),
        (e: unknown) => e instanceof StudioProjectError && e.code === 'not_found',
        `恶意 id「${evil}」存不进（save→not_found）`,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— 鉴权同认 x-api-key 头（Anthropic 协议工具习惯）——
test('鉴权同认 x-api-key 头', () => {
  const mw = fs.readFileSync(new URL('../src/auth/middleware.ts', import.meta.url), 'utf8');
  assert.ok(/x-api-key/.test(mw), '鉴权必须同认 x-api-key 头');
});

// ============================================================================
// ★T101 MCP 经命令行起进程加高危门 + 可启动命令白名单（升级方案 W10·2026-09-04·security-7）
//   「本地进程（stdio）MCP」这一类配置，本质是**在服务器上真起一个进程**——云端公开模式下，
//   任一客户账号都不该靠填一行启动命令就在别人的机器上跑任意程序。这组门禁钉死四条硬指标：
//     ① 普通用户拿非白名单命令点「测试连通」→ 403 且 **spawn 一次都不许发生**，对话 payload 里也不含这条服务；
//     ② npx 这类白名单内的命令照常起（能力一点没少）；
//     ③ 管理员 / 已授「编程功能」的账号照常起（他们本来就能在本机起进程，MCP 不另设更严的门）；
//     ④ env 注入类键（NODE_OPTIONS 等）400 人话拒绝——它们能让解释器在启动瞬间先执行别的代码。
//   ★铁律 0 两全解：PATH / PYTHONPATH **不拒**（补查找路径是正当配置能力，砍了就是弱化），
//     改走「进程值在前、用户值在后」的追加合并；HTTP 请求头里出现同名键更是完全正当，绝不误伤。
// ============================================================================

/** 搭台：临时目录 + 保险库 + McpStore + 注入计数 stub 的路由。 */
function mcpGateBed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t101-'));
  const store = new McpStore(dir, new Vault(dir));
  const counter = { spawns: 0 };
  const router = createMcpRouter(store, {
    probeStdio: async () => {
      counter.spawns++; // 生产里这一步就是 probeStdioMcp → child_process.spawn
      return { ok: true, toolCount: 1, tools: ['t'] };
    },
  });
  const userAuth = {
    username: 'bob',
    role: 'user' as const,
    profileDir: 'bob',
    permissions: { ...DEFAULT_USER_PERMISSIONS, plugins: true, terminal: false },
    via: 'session' as const,
    workspaceKey: 'bob',
  };
  const termAuth = { ...userAuth, permissions: { ...DEFAULT_USER_PERMISSIONS, plugins: true, terminal: true } };
  const adminAuth = { ...userAuth, username: 'admin', role: 'admin' as const, permissions: adminPermissions(), workspaceKey: 'admin' };
  return { dir, store, router, counter, userAuth, termAuth, adminAuth };
}

test('T101 MCP stdio 高危门：普通用户非白名单命令 → 403 且 spawn=0、对话 payload 不含该服务、条目一字不动', async () => {
  const bed = mcpGateBed();
  try {
    const bad = bed.store.create('bob', { name: '坏东西', transport: 'stdio', command: 'D:\\evil\\payload.exe' })!;
    bed.store.setEnabled('bob', bad.id, true);

    // ① 测试连通：403，且 probe 一次都没被调（★核心：绝不"先跑起来再说"）
    const res = mockRes(bed.userAuth);
    await callHandler(lastHandlerFor(bed.router, 'post', '/:id/test'), { params: { id: bad.id }, body: {} }, res);
    assert.equal(res.statusCode, 403, '非白名单启动命令的测试连通必须 403');
    assert.equal(bed.counter.spawns, 0, '★ 一次都不许起进程——403 之前就该拦住，绝不"先跑再说"');
    assert.ok(String((res.body as { error?: string }).error).includes('白名单'), '要说人话告诉用户为什么不行');
    // 守卫走整链同样拦得住（不是靠跳过中间件才 403）
    const resChain = mockRes(bed.userAuth);
    runRouteChain(bed.router, 'post', '/:id/test', { params: { id: bad.id }, body: {} }, resChain);
    assert.equal(bed.counter.spawns, 0, '整链跑一遍也一次都不许起进程');

    // ② 开启开关：同样 403（开启＝授权起进程）
    const res2 = mockRes(bed.userAuth);
    runRouteChain(bed.router, 'post', '/:id/enabled', { params: { id: bad.id }, body: { enabled: true } }, res2);
    assert.equal(res2.statusCode, 403, '开启一条非白名单 stdio 必须 403');

    // ③ 对话 payload：不下发这条服务
    const rt = bed.store.enabledRuntime('bob', bed.userAuth);
    assert.equal(rt.length, 0, '不放行的 stdio 条目不下发给引擎');
    assert.ok(!JSON.stringify(rt).includes('payload.exe'), '★ 对话 payload 里绝不能出现被挡的服务');

    // ④ ★铁律 0：条目原样保存，只是标「待管理员启用」——没被停用、没被删
    assert.equal(bed.store.list('bob', bed.userAuth).servers[0]!.pendingAdmin, true, '面板要如实标「待管理员启用」');
    const raw = bed.store.list('bob').servers[0]!;
    assert.equal(raw.enabled, true, '★ 条目绝不悄悄停用');
    assert.equal(raw.command, 'D:\\evil\\payload.exe', '★ 启动命令一字不动（管理员一键启用即恢复）');
  } finally {
    fs.rmSync(bed.dir, { recursive: true, force: true });
  }
});

test('T101 MCP stdio 高危门：白名单命中（npx / 全路径 node.exe 带参 / uvx）照常 spawn，能力一点没少', async () => {
  const bed = mcpGateBed();
  try {
    for (const cmd of ['npx', 'C:\\Program Files\\nodejs\\node.exe', '/usr/bin/uvx']) {
      const s = bed.store.create('bob', { name: cmd, transport: 'stdio', command: cmd })!;
      const res = mockRes(bed.userAuth);
      await callHandler(lastHandlerFor(bed.router, 'post', '/:id/test'), { params: { id: s.id }, body: {} }, res);
      assert.equal(res.statusCode, 200, '白名单命令「' + cmd + '」必须照常连通（basename 去后缀去路径去参数后命中）');
    }
    assert.equal(bed.counter.spawns, 3, '三条白名单命令各起一次——放行路径逐字节零变化');

    const rt = bed.store.enabledRuntime('bob', bed.userAuth);
    assert.equal(rt.length, 3, '白名单条目照常下发给引擎');
    assert.ok(rt.every((s) => s.stdio_permitted === true), '放行的 stdio 要带 stdio_permitted 供引擎二次核验（双闸）');
    assert.ok(mcpCommandBases('C:\\Program Files\\nodejs\\node.exe').includes('node'), '★ 带空格的真实安装路径必须认得出（只按首个空白前的词切会漏掉它＝把配得起来的服务判成配不起来）');
    assert.equal(mcpCommandBase('node server.js'), 'node', '把参数写进命令栏的老写法同样认得出');
  } finally {
    fs.rmSync(bed.dir, { recursive: true, force: true });
  }
});

test('T101 MCP stdio 高危门：管理员与已授「编程功能」的账号照常起（他们本来就能起进程，MCP 不另设更严的门）', async () => {
  const bed = mcpGateBed();
  try {
    const cmd = 'D:\\custom\\my-mcp-server.exe';
    // 管理员自己的工作区
    const asAdmin = bed.store.create('admin', { name: '自定义', transport: 'stdio', command: cmd })!;
    const r1 = mockRes(bed.adminAuth);
    await callHandler(lastHandlerFor(bed.router, 'post', '/:id/test'), { params: { id: asAdmin.id }, body: {} }, r1);
    assert.equal(r1.statusCode, 200, '★ 管理员不受白名单限制（本地桌面模式主人就是管理员，零影响）');
    assert.equal(bed.counter.spawns, 1, '管理员 spawn=1');

    // 已被授予 terminal（编程功能）的普通账号
    const asUser = bed.store.create('bob', { name: '自定义', transport: 'stdio', command: cmd })!;
    const r2 = mockRes(bed.termAuth);
    await callHandler(lastHandlerFor(bed.router, 'post', '/:id/test'), { params: { id: asUser.id }, body: {} }, r2);
    assert.equal(r2.statusCode, 200, '★ 已授「编程功能」的账号本来就能起进程，MCP 不许更严');
    assert.equal(bed.counter.spawns, 2, 'terminal 账号 spawn 递增 1');
    assert.equal(bed.store.enabledRuntime('bob', bed.termAuth).length, 1, 'terminal 账号的条目照常下发');
    assert.equal(bed.store.enabledRuntime('bob', bed.userAuth).length, 0, '同一条给没授权的账号看仍是挡着的');

    // 管理员一键启用：给普通账号的这一条盖章后，普通视角也恢复
    const r3 = mockRes(bed.adminAuth);
    runRouteChain(bed.router, 'post', '/:id/admin-enable', { params: { id: asUser.id }, body: { workspaceKey: 'bob' } }, r3);
    assert.equal(r3.statusCode, 200, '管理员一键启用应成功');
    assert.equal(bed.store.enabledRuntime('bob', bed.userAuth).length, 1, '★ 一键启用后普通用户视角立刻恢复下发');
    // 普通用户不许自己一键启用（adminOnly 整链拦住）
    const r4 = mockRes(bed.userAuth);
    runRouteChain(bed.router, 'post', '/:id/admin-enable', { params: { id: asUser.id }, body: {} }, r4);
    assert.equal(r4.statusCode, 403, '普通用户绝不能自己给自己盖章');
    // 白名单编辑同样仅管理员
    const r5 = mockRes(bed.userAuth);
    runRouteChain(bed.router, 'put', '/allowlist', { body: { allowlist: ['sh'] } }, r5);
    assert.equal(r5.statusCode, 403, '白名单是全局设置，普通用户改不动');
    assert.deepEqual(bed.store.stdioAllowlist(), DEFAULT_STDIO_ALLOWLIST, '被拒的请求一个字都不许写进去');
    const r6 = mockRes(bed.adminAuth);
    runRouteChain(bed.router, 'get', '/allowlist', {}, r6);
    assert.deepEqual((r6.body as { defaults: string[] }).defaults, DEFAULT_STDIO_ALLOWLIST, '管理员读得到默认四项');
  } finally {
    fs.rmSync(bed.dir, { recursive: true, force: true });
  }
});

test('T101 MCP env 注入键：NODE_OPTIONS 等 400 拒绝；★PATH/PYTHONPATH 保能力（追加合并）、请求头绝不误伤', () => {
  const bed = mcpGateBed();
  try {
    // ① 硬拒清单：大小写不敏感，新建与修改两处都拦
    for (const key of ['NODE_OPTIONS', 'node_options', 'LD_PRELOAD', 'PYTHONSTARTUP']) {
      const res = mockRes(bed.userAuth);
      runRouteChain(bed.router, 'post', '/', { body: { name: 'x', transport: 'stdio', command: 'npx', env: { [key]: '--require /tmp/x.js' } } }, res);
      assert.equal(res.statusCode, 400, 'env 注入键 ' + key + ' 必须 400 拒绝');
      assert.ok(String((res.body as { error?: string }).error).includes(key), '要把用户写的那个键原样回给他看');
    }
    assert.equal(bed.store.list('bob').servers.length, 0, '被拒的新建一条都不许落盘');

    const ok = bed.store.create('bob', { name: '正常', transport: 'stdio', command: 'npx' })!;
    const resPut = mockRes(bed.userAuth);
    runRouteChain(bed.router, 'put', '/:id', { params: { id: ok.id }, body: { env: { NODE_OPTIONS: 'x' } } }, resPut);
    assert.equal(resPut.statusCode, 400, '修改时同样拦（第一道闸两处齐备）');

    // ② ★铁律 0 两全解：PATH / PYTHONPATH 不在拒绝清单里——补查找路径是正当能力
    for (const key of ['PATH', 'PYTHONPATH']) {
      assert.ok(!REJECT_ENV_KEYS.includes(key), '★ ' + key + ' 绝不能进硬拒清单（那会把「能配起来的服务」变成「配不起来 + 一句提示」）');
      assert.deepEqual(findRejectedEnvKeys({ [key]: '/opt/bin' }), [], key + ' 不该被判为注入键');
    }
    const resPath = mockRes(bed.userAuth);
    runRouteChain(bed.router, 'post', '/', { body: { name: '补路径', transport: 'stdio', command: 'npx', env: { PATH: '/opt/bin', PYTHONPATH: '/opt/py', API_TOKEN: 'k' } } }, resPath);
    assert.equal(resPath.statusCode, 200, '★ 给 MCP 服务补查找路径必须照常配得起来');
    const saved = (resPath.body as { server: { envKeys: string[] } }).server;
    assert.deepEqual(saved.envKeys, ['PATH', 'PYTHONPATH', 'API_TOKEN'], '三个键原样保住（合并规则在 spawn 那一层做）');

    // ③ 请求头绝不误伤：HTTP 头里出现同名键完全正当
    const resHdr = mockRes(bed.userAuth);
    runRouteChain(bed.router, 'post', '/', { body: { name: '远程', transport: 'sse', url: 'https://mcp.example.com/sse', headers: { NODE_OPTIONS: 'x', Authorization: 'Bearer y' } } }, resHdr);
    assert.equal(resHdr.statusCode, 200, '★ 请求头不是环境变量，不该被 env 闸拦下');
    assert.deepEqual((resHdr.body as { server: { headerKeys: string[] } }).server.headerKeys, ['NODE_OPTIONS', 'Authorization'], '★ 请求头同名键原样保留（env 归一与 headers 归一必须是两份函数）');

    // ④ spawn 前那一层的合并语义（sanitizeMcpEnv 与引擎侧 _merge_mcp_env 同一口径）
    const merged = sanitizeMcpEnv({ PATH: '/usr/bin' }, { PATH: '/opt/bin', NODE_OPTIONS: '--require x', API: 'k' });
    assert.equal(merged.PATH, '/usr/bin' + path.delimiter + '/opt/bin', '★ 系统路径在前（劫持 node/python 被堵死）、用户段在后（扩展能力保住）');
    assert.equal(merged.NODE_OPTIONS, undefined, 'spawn 前再剥一次注入键（第二道闸）');
    assert.equal(merged.API, 'k', '普通环境变量原样透传');
  } finally {
    fs.rmSync(bed.dir, { recursive: true, force: true });
  }
});

test('T101 源码闸：对话/通道/启动三处接线不许断（enabledRuntime 传 auth、bootstrap 接 gateResolver、引擎双闸）', () => {
  const rd = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const croutes = rd('../src/chat/routes.ts');
  assert.ok(/enabledRuntime\(a\.workspaceKey,\s*a\)/.test(croutes), '网页对话必须把 auth 传进 enabledRuntime——不传＝这道门形同虚设');
  const boot = rd('../src/server/bootstrap.ts');
  assert.ok(/mcpStore\.setGateResolver\(/.test(boot), 'bootstrap 必须接 gateResolver——通道/后台路径靠它反解主体');
  assert.ok(/scanPendingAdmin\(\)/.test(boot), 'bootstrap 必须跑存量迁移扫描');
  assert.ok(/个 MCP 服务待管理员启用/.test(boot), '告警要如实报「N 个待启用」');
  assert.ok(/u\.role === 'admin'/.test(boot) && /pushScheduledText\(/.test(boot), '告警必须真解析出管理员账号再推');
  const gw = rd('../src/channels/gateway-reply.ts');
  assert.ok(/gateResolver/.test(gw), '通道侧要注明靠 gateResolver 反解（绝不硬编成「普通用户」砍掉主人的能力）');
  const eng = fs.readFileSync(new URL('../../../engine/owlagent_engine/tools.py', import.meta.url), 'utf8');
  assert.ok(/cfg\.get\("stdio_permitted"\)\s*or\s*_ALLOW_SHELL/.test(eng), '引擎侧必须再判一次（双闸），否则后端一破全破');
  assert.ok(/需管理员启用/.test(eng), '引擎被挡时要如实回话，绝不静默跳过');
  const mc = fs.readFileSync(new URL('../../../engine/owlagent_engine/mcp_client.py', import.meta.url), 'utf8');
  // 2026-09-27 收紧：底子必须是剥掉系统内部令牌的环境（public_env），第三方插件拿不到内部令牌；原样 os.environ 不再算过
  assert.ok(/_merge_mcp_env\(public_env\(\), self\.env\)/.test(mc) && !/_merge_mcp_env\(os\.environ/.test(mc), '引擎起进程前必须过 env 闸（第三道），且底子不带系统内部令牌（不许再拿原样的进程环境给第三方插件）');
  assert.ok(/_MCP_MERGE_ENV = \{"path", "pythonpath"\}/.test(mc), '★ PATH/PYTHONPATH 走追加合并而非拒绝——两端同一口径');
});

// ★T102 公开模式文件读能力卡 + 数据根敏感库（升级方案 2026-09-04）：
//   ① 本地桌面模式与管理员**逐字节零回归**（缺省 permit、fs 段不启用，本机文件全权照旧）；
//   ② 公开模式普通同事的四个授予根只能是本人目录，绝不能把别人的目录塞进去；
//   ③ 数据根里的账号 / 会话 / 凭据库两端一律拒读拒写，但**用户自己项目里的同名文件绝不误伤**。
//   既有 allow_fs_read / allow_fs_write 表达式闸与全 src 扫描一字未动（本卡刻意避开那些表达式）。
test('T102：公开模式能力卡只圈本人目录、本地与管理员回缺省；数据根敏感库两端拒、项目同名文件照读', async () => {
  const { buildUserScopedPermit } = await import('../src/runtime/capability-permit.js');
  const { checkRead, checkWrite, isSensitiveDataRootFile } = await import('../src/core/path-guard.js');
  const savedPublic = process.env.OWLAGENT_PUBLIC_MODE;
  const savedApp = process.env.OWLAGENT_APP_DATA;
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t102-sec-')));
  try {
    process.env.OWLAGENT_APP_DATA = tmp;
    const mine = { role: 'user', profileDir: 'u-zhang-3f2a9c', username: 'zhang', convRoot: path.join(tmp, 'workspace', 'conv-9'), filesRoot: path.join(tmp, 'files') };

    // ① 本地桌面模式：普通用户也是缺省 permit（能力分毫不减）
    delete process.env.OWLAGENT_PUBLIC_MODE;
    assert.equal(buildUserScopedPermit(mine).fs.enabled, false, '本地模式普通用户 fs 段必须未启用（零回归）');

    // ② 公开模式：管理员仍缺省；普通同事四个根全在本人目录、绝无他人段
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    assert.equal(buildUserScopedPermit({ ...mine, role: 'admin' }).fs.enabled, false, '公开模式管理员照旧全权');
    const p = buildUserScopedPermit(mine);
    assert.equal(p.fs.enabled, true);
    assert.equal(p.fs.roots.length, 4);
    const norm = (x: string): string => x.split(String.fromCharCode(92)).join('/').toLowerCase();
    for (const r of p.fs.roots) {
      assert.ok(norm(r).includes('zhang') || norm(r).includes('conv-9'), `授予根必须落在本人目录：${r}`);
      assert.ok(!norm(r).includes('u-li-') && !norm(r).includes('/deliveries/li'), `绝不能圈进别人的目录：${r}`);
    }
    assert.ok(p.fs.actions.includes('write'), '写能力不因本卡收成只读（铁律 0）');

    // ③ 数据根敏感库：读写都拒；数据根子目录 / 用户自己项目里的同名文件照读
    assert.equal(isSensitiveDataRootFile(path.join(tmp, 'users.json'), tmp), true);
    assert.equal(isSensitiveDataRootFile('D:/proj/users.json', tmp), false, '用户自己项目里的同名文件绝不误伤');
    assert.equal(isSensitiveDataRootFile(path.join(tmp, 'workspace', 'conv-9', 'users.json'), tmp), false, '数据根子目录里的同名文件绝不误伤');
    assert.notEqual(checkRead(path.join(tmp, 'vpn-config.json')), null, '数据根 vpn-config.json 必须拒读');
    assert.notEqual(checkRead(path.join(tmp, 'proxy-config.json')), null, '数据根 proxy-config.json 必须拒读');
    assert.notEqual(checkWrite(path.join(tmp, 'sessions.json')), null, '数据根 sessions.json 必须拒写');
    fs.mkdirSync(path.join(tmp, 'workspace', 'conv-9'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'workspace', 'conv-9', '报告.docx'), 'x');
    assert.equal(checkRead(path.join(tmp, 'workspace', 'conv-9', '报告.docx')), null, '普通文档照读（没把读功能整坏）');
  } finally {
    if (savedPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE; else process.env.OWLAGENT_PUBLIC_MODE = savedPublic;
    if (savedApp === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = savedApp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ★T102 首登强制改密裁决（不起服务·直调路由）：公开模式下内置 admin + 初始密码文件仍在 → mustChangePassword=true；
//   改密后（文件被清）→ false；本地桌面模式恒 false（单机使用绝不被打断）；普通用户永远 false。
test('T102：/api/models/state 的 mustChangePassword 只在「公开模式 + 内置 admin + 初始密码文件还在」时为真', async () => {
  const { createModelsRouter } = await import('../src/models/routes.js');
  const savedPublic = process.env.OWLAGENT_PUBLIC_MODE;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t102-state-'));
  try {
    const accounts = new AccountStore(tmp);
    accounts.ensureBuiltinAdmin();
    const initFile = path.join(tmp, 'initial-admin-password.txt');
    assert.ok(fs.existsSync(initFile));
    const router = createModelsRouter(new ModelStore(tmp, new Vault(tmp)), undefined, accounts);
    const ask = (auth: unknown): Record<string, unknown> => {
      const res = mockRes(auth);
      runRoute(router, 'get', '/state', {}, res);
      return res.body as Record<string, unknown>;
    };
    const adminAuth = { username: 'admin', role: 'admin', workspaceKey: 'admin', profileDir: 'default', permissions: { models: true } };
    const userAuth = { username: 'bob', role: 'user', workspaceKey: 'bob', profileDir: 'u-bob', permissions: { models: true } };

    // ① 本地桌面模式：恒 false（哪怕初始密码文件还在——单机不打断）
    delete process.env.OWLAGENT_PUBLIC_MODE;
    assert.equal(ask(adminAuth).mustChangePassword, false, '本地桌面模式绝不强制改密');

    // ② 公开模式 + 内置 admin + 文件还在 → true；普通用户永远 false
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    assert.equal(ask(adminAuth).mustChangePassword, true, '公开模式 admin 首登须改密');
    assert.equal(ask(userAuth).mustChangePassword, false, '普通同事不受这条约束');

    // ③ 改密后文件被清 → 不再强制；needsOnboarding 语义一字未动
    accounts.updateUser('admin', { password: '新密码12345678' });
    const after = ask(adminAuth);
    assert.equal(after.mustChangePassword, false, '改密后不再强制');
    assert.equal(after.needsOnboarding, true, '新手引导裁决口径一字不变（没配模型仍为 true）');
  } finally {
    if (savedPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE; else process.env.OWLAGENT_PUBLIC_MODE = savedPublic;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ══════════ T104：未登录公开入口的请求体小上限 + 按 IP 登录节流 ══════════
// 背景：/api/auth/login 等四条路由在鉴权之前就能被任何人打到，给它们 100MB 的解析预算＝白送内存；
//      而 login 每次都跑 scryptSync（同步 CPU 重），无节流时单机就能被拖住。
// 铁律 0 的红线：小上限**只**挂这四条——/api/v1（接口密钥通道传大图）、
//      /api/channels 与所有已登录路由必须照旧 OWLAGENT_MAX_BODY（默认 100mb），一分能力都不许少。

/** 起一个临时 http 服务并返回 base 地址与关闭函数（照 bootstrap 的挂法搭 mini app 用）。 */
async function listenTemp(app: express.Express): Promise<{ base: string; close: () => Promise<void> }> {
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = srv.address() as { port: number };
  return {
    base: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

test('T104：未登录公开路由 10MB 体 → 413（解析层就拦下·处理函数根本没被调到）；同一应用的已登录路由 100MB 体照常 200', async () => {
  // 照抄 bootstrap.ts 的两行挂法：先挂四条公开路由的小解析器 + 人话 413，再挂全局 100mb。
  const app = express();
  const PUBLIC_BODY_ROUTES = ['/api/auth/login', '/api/auth/bootstrap-token', '/api/health', '/api/version'];
  app.use(PUBLIC_BODY_ROUTES, express.json({ limit: process.env.OWLAGENT_PUBLIC_BODY || '64kb' }));
  app.use(PUBLIC_BODY_ROUTES, ((err: Error & { type?: string; status?: number }, _req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      res.status(413).json({ error: '请求体过大——登录/健康检查这类公开接口只接受小体请求' });
      return;
    }
    next(err);
  }) as express.ErrorRequestHandler);
  app.use(express.json({ limit: '100mb' }));
  let loginHandlerHits = 0;
  app.post('/api/auth/login', (req, res) => { loginHandlerHits++; res.json({ ok: true, got: Object.keys(req.body || {}).length }); });
  app.post('/api/chat', (req, res) => res.json({ ok: true, len: String((req.body as { pad?: string }).pad || '').length }));
  const { base, close } = await listenTemp(app);
  try {
    const J = { 'Content-Type': 'application/json' };
    // ① 未登录 10MB 登录体 → 413 且是 JSON 人话
    const big = JSON.stringify({ username: 'a', password: 'b', pad: 'x'.repeat(10 * 1024 * 1024) });
    const r413 = await fetch(base + '/api/auth/login', { method: 'POST', headers: J, body: big });
    assert.strictEqual(r413.status, 413, '未登录 10MB 登录体必须 413');
    assert.match(String((await r413.json() as { error?: string }).error || ''), /请求体过大/, '413 必须是人话 JSON（不是 express 默认 HTML）');
    // “不堆内存”的真凭据：解析器看 Content-Length 就当场拒，路由处理函数根本没被叫到——
    //   请求体一个字节都没被缓冲（本进程既是客户端又是服务端，量 rss 区分不出发信方的那份，故直接铉机制）。
    assert.strictEqual(loginHandlerHits, 0, '超限请求必须在解析层就被拦下（路由处理函数不得被调到，说明体没被收进内存）');
    // ② 正常小体登录照常 200（小上限绝不误伤正常登录）
    const rOk = await fetch(base + '/api/auth/login', { method: 'POST', headers: J, body: JSON.stringify({ username: 'a', password: 'b' }) });
    assert.strictEqual(rOk.status, 200, '正常体登录照常 200');
    assert.strictEqual(loginHandlerHits, 1, '正常体才真正走到业务处理（小上限绝不误伤正常登录）');
    // ③ 已登录/大体路由不受影响：100MB 体照常 200（能力一分不减）
    const huge = JSON.stringify({ pad: 'x'.repeat(100 * 1024 * 1024 - 64) });
    const rBig = await fetch(base + '/api/chat', { method: 'POST', headers: J, body: huge });
    assert.strictEqual(rBig.status, 200, '已登录大体路由 100MB 照常 200（OWLAGENT_MAX_BODY 口径不动）');
  } finally {
    await close();
  }

  // —— 源码闸（防回潮，这是关键）——
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  const bodyPolicySrc = fs.readFileSync(new URL('../src/server/body-policy.ts', import.meta.url), 'utf8');
  assert.match(
    bodyPolicySrc,
    /PUBLIC_BODY_ROUTES\s*=\s*\[[^\]]*'\/api\/auth\/login'[^\]]*'\/api\/auth\/bootstrap-token'[^\]]*'\/api\/health'[^\]]*'\/api\/version'/,
    'body-policy.ts 必须只把这四条公开路由列进小上限名单',
  );
  assert.match(bootSrc, /OWLAGENT_PUBLIC_BODY \|\| '64kb'/, '公开体上限必须可配（OWLAGENT_PUBLIC_BODY）——只加可调项，不加不可调天花板');
  assert.ok(
    bootSrc.indexOf('PUBLIC_BODY_ROUTES, express.json') < bootSrc.indexOf('express.json({ limit: process.env.OWLAGENT_MAX_BODY'),
    '小上限解析器必须挂在全局 100mb 解析器之前，否则先解析者是 100mb 那个、体闸形同虚设',
  );
  assert.ok(
    !/PUBLIC_BODY_ROUTES[\s\S]{0,400}'\/api\/v1'/.test(bootSrc)
      && !/PUBLIC_BODY_ROUTES[\s\S]{0,400}'\/api\/channels'/.test(bootSrc),
    '/api/v1、/api/channels 绝不许被拖进小上限名单（接口密钥通道传大图、通道回调收大包是既有能力）',
  );
});

test('T104：/api/v1、根级挂载与 /api/channels 的 20MB 体绝不被 413（大体通道能力不减）', async () => {
  const app = express();
  const PUBLIC_BODY_ROUTES = ['/api/auth/login', '/api/auth/bootstrap-token', '/api/health', '/api/version'];
  app.use(PUBLIC_BODY_ROUTES, express.json({ limit: '64kb' }));
  app.use(express.json({ limit: '100mb' }));
  for (const p of ['/api/v1/chat/completions', '/gateway/v1/messages', '/api/channels/wecom/callback']) {
    app.post(p, (req, res) => res.json({ ok: true, len: String((req.body as { pad?: string }).pad || '').length }));
  }
  const { base, close } = await listenTemp(app);
  try {
    const body = JSON.stringify({ pad: 'x'.repeat(20 * 1024 * 1024) });
    for (const p of ['/api/v1/chat/completions', '/gateway/v1/messages', '/api/channels/wecom/callback']) {
      const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.strictEqual(r.status, 200, `${p} 的 20MB 体必须照常 200（绝不被公开体闸误伤）`);
      assert.strictEqual((await r.json() as { len: number }).len, 20 * 1024 * 1024, `${p} 必须完整收到 20MB 载荷`);
    }
  } finally {
    await close();
  }
});

test('T104：按 IP 登录节流——超阈值 429 + Retry-After、桶按 IP 独立、成功登录退还预算、可整条关闭', async () => {
  const { takeToken, refundToken, resetIpRateLimit, loginRateLimit } = await import('../src/auth/ip-rate-limit.js');
  const savedRate = process.env.OWLAGENT_LOGIN_RATE;
  try {
    resetIpRateLimit();
    process.env.OWLAGENT_LOGIN_RATE = '5';
    assert.strictEqual(loginRateLimit(), 5, '阈值可配');
    const now = Date.now(); // 固定时刻，免得回填令牌把断言冲淡
    for (let i = 0; i < 5; i++) assert.ok(takeToken('1.2.3.4', now).ok, `第 ${i + 1} 次应放行`);
    const blocked = takeToken('1.2.3.4', now);
    assert.strictEqual(blocked.ok, false, '超阈值必须挡下');
    assert.ok(blocked.retryAfter >= 1, '挡下时必须给出 Retry-After 秒数');
    // 桶按 IP 独立：同公司别的机器不被牵连（血泪第 22 条的口径在 IP 层同样成立）
    assert.ok(takeToken('5.6.7.8', now).ok, '另一个 IP 的桶必须是满的（绝不互相牵连）');
    // 登录成功退还预算：正常办公室全是成功登录，永远撞不到限速
    refundToken('1.2.3.4');
    assert.ok(takeToken('1.2.3.4', now).ok, '成功登录退还的令牌必须能再取一次');
    // 总开关：0 ＝ 整条关闭
    process.env.OWLAGENT_LOGIN_RATE = '0';
    resetIpRateLimit();
    for (let i = 0; i < 1000; i++) assert.ok(takeToken('1.2.3.4', now).ok, 'OWLAGENT_LOGIN_RATE=0 时必须恒放行');
  } finally {
    if (savedRate === undefined) delete process.env.OWLAGENT_LOGIN_RATE; else process.env.OWLAGENT_LOGIN_RATE = savedRate;
    resetIpRateLimit();
  }

  // 「中间件挂在哪几条路由上」原本是三条读源码正则（/login 挂了、/bootstrap-token 挂了、
  //   /logout /me /onboarded 没挂）。C26 已把这三件事整体换成行为断言，见
  //   apps/backend/test/security/login-rate-limit-wiring.test.ts：真起服务、真打请求、看谁被 429。
  //   为什么非换不可（2026-09-06 实测）：把 ipRateLimit 的函数体改成 `return next()` 直通之后，
  //   上面那三条正则**一条都不会红**（源码里 `r.post('/login', ipRateLimit,` 一字未动），
  //   而节流其实已经不干活了；同一改法下新的行为断言 4 条里红 3 条。
  //   「没多挂」那件事的证法也一并变强了：先把令牌桶打空，再打那三条已登录路由——
  //   桶空时凡是挂了节流的路由必然 429，它们没 429 才叫真没挂。

  // 与按账户锁的分工必须写在 login-lock.ts 里（否则后人会以为和血泪第 22 条自相矛盾）。
  // 这一条**保留文本断言**：它钉的是「这段口径写没写在源码注释里」，被测对象本身就是那段文字，
  // 没有对应的运行期行为可断——不是所有文本断言都该转，硬转就成了为转而转。
  const lockSrc = fs.readFileSync(new URL('../src/auth/login-lock.ts', import.meta.url), 'utf8');
  assert.ok(lockSrc.includes('ip-rate-limit.ts') && lockSrc.includes('永不锁任何账户'), 'login-lock.ts 必须写明与 IP 节流的分工口径');
});

test('T104：X-Forwarded-For 只在声明可信反代时才认（防伪造 IP 绕过登录节流）', async () => {
  const { clientIp } = await import('../src/auth/ip-rate-limit.js');
  const savedTrust = process.env.OWLAGENT_TRUST_PROXY;
  const fake = { headers: { 'x-forwarded-for': '9.9.9.9, 8.8.8.8' }, socket: { remoteAddress: '127.0.0.1' } };
  try {
    delete process.env.OWLAGENT_TRUST_PROXY;
    assert.strictEqual(clientIp(fake as never), '127.0.0.1', '没声明可信反代时一律用真实连接来源（伪造头无效）');
    process.env.OWLAGENT_TRUST_PROXY = '1';
    assert.strictEqual(clientIp(fake as never), '9.9.9.9', '声明了可信反代才认 X-Forwarded-For 首段');
    // 口径与 src/index.ts 一致：非空即认（别只认字符串 '1'，否则两处分叉）
    process.env.OWLAGENT_TRUST_PROXY = 'nginx';
    assert.strictEqual(clientIp(fake as never), '9.9.9.9', 'OWLAGENT_TRUST_PROXY 沿用「非空即认」口径');
    delete process.env.OWLAGENT_TRUST_PROXY;
    assert.strictEqual(clientIp({ headers: {}, socket: {} } as never), 'unknown', '连来源都拿不到时给稳定占位（绝不抛）');
  } finally {
    if (savedTrust === undefined) delete process.env.OWLAGENT_TRUST_PROXY; else process.env.OWLAGENT_TRUST_PROXY = savedTrust;
  }
});

// —— T106 · /dycrawl 两道闸（落盘红线 + AI 导航 SSRF）——
//   修复前实锤：①destDir 原样透传到 fs.mkdirSync(destDir,{recursive:true})，一道路径红线都没过——
//     `destDir=C:\Windows\x` 真会去建目录；②homeUrl 直接交给 manager.navigate（dycrawl/kscrawl 内的直连函数调用），
//     绕开了 POST /navigate 上的 SSRF 闸——这是全仓唯一一条能让 AI 把内置浏览器开到云元数据地址的旁路。
const T106_ADMIN = { username: 'admin', role: 'admin', workspaceKey: 'admin', profileDir: 'default', permissions: { browser: true, settings: true } };

/** /dycrawl 是 NDJSON 流式路由：闸放行后会 flushHeaders + write 逐行播报，mockRes 没这些方法——补齐并记下写出的行。 */
import { EventEmitter } from 'node:events';
function t106StreamRes(auth: unknown) {
  const events = new EventEmitter();
  const res = Object.assign(mockRes(auth), {
    once: events.once.bind(events),
    off: events.off.bind(events),
  }) as ReturnType<typeof mockRes> & Pick<EventEmitter, 'once' | 'off'> & {
    lines: string[]; headers: Record<string, string>; ended: boolean;
    setHeader(k: string, v: string): void; flushHeaders(): void; write(s: string): boolean; end(): void;
  };
  res.lines = [];
  res.headers = {};
  res.ended = false;
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.flushHeaders = () => {};
  res.write = (s: string) => { res.lines.push(String(s)); return true; };
  res.end = () => { res.ended = true; events.emit('finish'); };
  return res;
}
/** 跑 /dycrawl 的 handler 到底（env 只在同步前缀被读到，故先在 withTestEnv 里起、再在外面 await 完，绝不留悬空异步）。 */
async function t106RunDycrawl(router: unknown, env: Record<string, string | undefined>, req: unknown, res: unknown): Promise<void> {
  let p: Promise<void> | undefined;
  withTestEnv(env, () => {
    p = callHandler(lastHandlerFor(router, 'post', '/dycrawl'), req, res);
  });
  await p;
}

test('T106·/dycrawl 落盘红线：本地模式系统目录 400 且拒绝发生在 mkdirSync 之前（其它目录照旧全权）', async () => {
  const { createBrowserRouter: mkRouter } = await import('../src/browser/routes.js');
  const { HarvestStore: HS } = await import('../src/browser/harvest.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t106-dy-'));
  try {
    const router = mkRouter({} as never, new HS(dir) as never);
    const bad = 'C:\\Windows\\owl-t106-probe';
    const res = t106StreamRes(T106_ADMIN);
    await t106RunDycrawl(router, { OWLAGENT_PUBLIC_MODE: undefined }, { body: { homeUrl: 'https://example.com/user/abc', destDir: bad }, header: () => '' }, res);
    assert.equal(res.statusCode, 400, '系统目录必须当场 400');
    assert.match(String((res.body as { error?: string }).error), /系统目录|不能写/, '错误要说人话');
    assert.ok(!fs.existsSync(bad), '拒绝必须发生在 mkdirSync 之前（一个目录都不许留下）');

    // 零回归：普通目录（既不是三红线、也不在产品自身目录里）照旧放行——本地「除三红线外本机文件全权」一字未减。
    const ok = path.join(dir, '抓取产物');
    const res2 = t106StreamRes(T106_ADMIN);
    await t106RunDycrawl(router, { OWLAGENT_PUBLIC_MODE: undefined }, { body: { homeUrl: 'not-a-url', destDir: ok }, header: () => '' }, res2);
    assert.notEqual(res2.statusCode, 400, '普通目录绝不许被新闸误伤（人工手输网址也不判 SSRF）');
    assert.ok(res2.ended, '放行后照旧走的是 NDJSON 流式回执（与修改前同一条路）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T106·/dycrawl 与爬虫内导航的 SSRF 闸：AI 驱动打内网/云元数据一律拒，人工与环回仿真站照旧', async () => {
  const { createBrowserRouter: mkRouter } = await import('../src/browser/routes.js');
  const { HarvestStore: HS } = await import('../src/browser/harvest.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t106-ssrf-'));
  try {
    const router = mkRouter({} as never, new HS(dir) as never);
    const TOKEN = 'tok-t106-internal';
    const aiReq = (homeUrl: string) => ({
      body: { homeUrl, destDir: path.join(dir, 'out') },
      header: (n: string) => (n.toLowerCase() === 'x-owlagent-internal' ? TOKEN : ''),
    });
    // ① AI 驱动（带内部令牌）打云元数据 → 400
    const res = t106StreamRes(T106_ADMIN);
    await t106RunDycrawl(router, { OWLAGENT_INTERNAL_TOKEN: TOKEN, OWLAGENT_PUBLIC_MODE: undefined }, aiReq('http://169.254.169.254/latest/meta-data/'), res);
    assert.equal(res.statusCode, 400, 'AI 抓取到云元数据地址必须拒');
    assert.match(String((res.body as { error?: string }).error), /内网|本地地址/, '拒绝理由与 /navigate 同一句');

    // ② AI 驱动打环回仿真站 → 放行（e2e-videocrawl 的仿真站就是 127.0.0.1，这条能力一字不减）
    const res2 = t106StreamRes(T106_ADMIN);
    await t106RunDycrawl(router, { OWLAGENT_INTERNAL_TOKEN: TOKEN, OWLAGENT_PUBLIC_MODE: undefined }, aiReq('http://127.0.0.1:8899/user/abc123'), res2);
    assert.notEqual(res2.statusCode, 400, '环回仿真站/本地镜像站必须照旧能抓');

    // ③ 人工在面板里手输内网地址 → 不受限（与 /navigate 逐字同条件：只对 AI 驱动判）
    const res3 = t106StreamRes(T106_ADMIN);
    await t106RunDycrawl(router, { OWLAGENT_INTERNAL_TOKEN: TOKEN, OWLAGENT_PUBLIC_MODE: undefined }, { body: { homeUrl: 'http://192.168.1.9/user/abc', destDir: path.join(dir, 'out') }, header: () => '' }, res3);
    assert.notEqual(res3.statusCode, 400, '同事手输内网站点是本人明确意图、不是注入，绝不拦');

    // ④ 爬虫执行器自洽：两支爬虫内部也各判一次（别把安全全押在路由层）
    const dySrc = fs.readFileSync(new URL('../src/browser/dycrawl.ts', import.meta.url), 'utf8');
    const ksSrc = fs.readFileSync(new URL('../src/browser/kscrawl.ts', import.meta.url), 'utf8');
    assert.ok(dySrc.includes('assertAgentNavigable(homeUrl)'), 'dycrawl 必须自判一次');
    assert.ok(ksSrc.includes('assertAgentNavigable(homeUrl)'), 'kscrawl 必须自判一次');
    assert.ok(ksSrc.includes("return fail('博主主页地址只支持 http(s)')"), 'kscrawl 顺带补齐原先缺的协议校验');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T106·/dycrawl 公开模式改落点：忽略传入路径落本人交付夹，且落点确定性（断点续抓不被打断）', async () => {
  const { crawlOutDirFor } = await import('../src/browser/routes.js');
  const base = path.join(os.tmpdir(), 'oa-t106-base', 'alice', 'wk');
  const a1 = crawlOutDirFor(base, 'https://www.example.com/user/abc123');
  const a2 = crawlOutDirFor(base, 'https://www.example.com/user/abc123');
  const b1 = crawlOutDirFor(base, 'https://www.example.com/user/zzz999');
  assert.equal(a1, a2, '同一博主主页必须永远算出同一目录——否则「已落过的视频跳过」的断点续抓当场作废');
  assert.notEqual(a1, b1, '不同博主必须分目录——共用一个目录会把别人的视频并进汇总 md、还会互相覆盖');
  assert.ok(a1.startsWith(path.join(base, '视频评论')), '落点在本人交付夹的「视频评论」下');
  assert.ok(!a1.includes('..'), '落点不含穿越段');
  // 地址不成形也照样算得出确定性落点（真正的地址校验在上游 SSRF 闸与爬虫内，这里绝不抛）
  assert.ok(crawlOutDirFor(base, 'not-a-url').includes('site-'));

  // 路由接线闸：公开模式必须改落点、本地模式必须过三红线，且改了落点要如实播报
  const src = fs.readFileSync(new URL('../src/browser/routes.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('isPublicMode()') && src.includes('resolveDeliveryDir('), '公开模式必须改落点');
  assert.ok(src.includes('checkWrite(destDir)'), '本地模式必须过三红线');
  assert.ok(src.includes('destDir: outDir'), '算出来的落点必须真传给爬虫（不是算完不用）');
  assert.ok(/outDir !== destDir[\s\S]{0,200}writeLine/.test(src), '落点被改了必须如实播报（回执不许撒谎）');
  // 对账表登记（T102 立的公开模式高危位表）：这是一条真实缺省，不登记＝表与实现漂移
  const policy = fs.readFileSync(new URL('../src/config/public-mode-policy.ts', import.meta.url), 'utf8');
  assert.ok(policy.includes("flag: 'dycrawl.destDir'"), 'dycrawl 落点缺省必须登记进公开模式对账表');
});

// —— T106 · 对外接口密钥面属主过滤 + 账号可用性 ——
//   修复前实锤：默认权限就带 settings，任何同事都能 GET / 列出全站所有人的密钥前缀与绑定用户名，
//   还能停掉/删掉别人的密钥、翻全站总开关；authKey 只验密钥不验账号——同事停用后手里的密钥照跑。
test('T106·接口密钥属主过滤：列表只见自己、越权停/删一律 404、全站总开关仅管理员', async () => {
  const { ApiServiceStore: AS } = await import('../src/apiservice/store.js');
  const { createApiServiceAdminRouter } = await import('../src/apiservice/routes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t106-api-'));
  try {
    const store = new AS(dir);
    const ka = store.createKey('alice', 'A 的密钥')!;
    const kb = store.createKey('bob', 'B 的密钥')!;
    assert.ok(ka && kb);
    const router = createApiServiceAdminRouter(store);
    const userAuth = (u: string) => ({ username: u, role: 'user', workspaceKey: u, profileDir: 'u-' + u, permissions: { settings: true } });
    const adminAuth = { username: 'admin', role: 'admin', workspaceKey: 'admin', profileDir: 'default', permissions: { settings: true } };

    // ① 列表：普通用户只见自己那把；管理员看全部（运维能力不减）
    const r1 = mockRes(userAuth('alice'));
    runRoute(router, 'get', '/', { body: {} }, r1);
    const keys1 = (r1.body as { keys: Array<{ username: string }> }).keys;
    assert.equal(keys1.length, 1, '普通用户只该看见自己的密钥');
    assert.equal(keys1[0].username, 'alice');
    const r2 = mockRes(adminAuth);
    runRoute(router, 'get', '/', { body: {} }, r2);
    assert.equal((r2.body as { keys: unknown[] }).keys.length, 2, '管理员照旧看全部');

    // ② 攻击样本：B 删 A 的密钥 → 404 且一把没少；B 停 A 的密钥 → 404 且 A 那把仍 enabled
    const rDel = mockRes(userAuth('bob'));
    runRoute(router, 'delete', '/keys/:id', { params: { id: ka.key.id }, body: {} }, rDel);
    assert.equal(rDel.statusCode, 404, '越权删必须当「不存在」（不泄漏存在性）');
    assert.equal(store.listKeys().keys.length, 2, '一把都不许少');
    const rOff = mockRes(userAuth('bob'));
    runRoute(router, 'post', '/keys/:id/enabled', { params: { id: ka.key.id }, body: { enabled: false } }, rOff);
    assert.equal(rOff.statusCode, 404, '越权停必须 404');
    assert.equal(store.listKeys().keys.find((k) => k.id === ka.key.id)!.enabled, true, 'A 的密钥仍启用');

    // ③ 零回归：本人管自己的照旧（停 → 删）；管理员跨用户运维照旧
    const rSelfOff = mockRes(userAuth('alice'));
    runRoute(router, 'post', '/keys/:id/enabled', { params: { id: ka.key.id }, body: { enabled: false } }, rSelfOff);
    assert.equal(rSelfOff.statusCode, 200, '本人停自己的密钥照旧');
    assert.equal(store.listKeys().keys.find((k) => k.id === ka.key.id)!.enabled, false);
    const rSelfDel = mockRes(userAuth('alice'));
    runRoute(router, 'delete', '/keys/:id', { params: { id: ka.key.id }, body: {} }, rSelfDel);
    assert.equal(rSelfDel.statusCode, 200, '本人删自己的密钥照旧');
    const rAdminDel = mockRes(adminAuth);
    runRoute(router, 'delete', '/keys/:id', { params: { id: kb.key.id }, body: {} }, rAdminDel);
    assert.equal(rAdminDel.statusCode, 200, '管理员跨用户管密钥的能力不许被收窄');

    // ④ 全站总开关：普通用户 403（文案指路）、管理员 200
    const rEn = mockRes(userAuth('alice'));
    runRoute(router, 'post', '/enabled', { body: { enabled: true } }, rEn);
    assert.equal(rEn.statusCode, 403, '全站总开关仅管理员');
    assert.match(String((rEn.body as { error?: string }).error), /管理员/, '403 要指路，不是一句冷冰冰的没权限');
    const rEn2 = mockRes(adminAuth);
    runRoute(router, 'post', '/enabled', { body: { enabled: true } }, rEn2);
    assert.equal(rEn2.statusCode, 200, '管理员照旧能开');

    // ⑤ 源码闸：管理路由里绝不许再出现「不带属主参的 listKeys()」
    const src = fs.readFileSync(new URL('../src/apiservice/routes.ts', import.meta.url), 'utf8');
    const adminSeg = src.slice(src.indexOf('export function createApiServiceAdminRouter'), src.indexOf('export function createOpenAICompatRouter'));
    assert.ok(!/store\.listKeys\(\)/.test(adminSeg), '管理路由的 listKeys 一律要带属主参，否则新建密钥的回执还会吐出全站密钥');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T106·账号停用级联吊销：会话全清（不误伤别人）+ 名下密钥全停 + /api/v1 当场 401', async () => {
  const { ApiServiceStore: AS } = await import('../src/apiservice/store.js');
  const { createOpenAICompatRouter } = await import('../src/apiservice/routes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t106-casc-'));
  try {
    // ① TokenStore.revokeAllOf：alice 的普通会话 2 枚 + 管理员代登 alice 1 枚 全清，bob 的绝不误伤
    const tokens = new TokenStore(dir);
    const a1 = tokens.issueSession('alice');
    const a2 = tokens.issueSession('alice');
    const imp = tokens.issueImpersonation('admin', 'alice');
    const b1 = tokens.issueSession('bob');
    assert.equal(tokens.revokeAllOf('alice'), 3, '两枚普通会话 + 一枚代登会话都要清');
    assert.equal(tokens.verifySession(a1), null);
    assert.equal(tokens.verifySession(a2), null);
    assert.equal(tokens.verifyImpersonation(imp.token), null, '别人代登他的那枚也必须断');
    assert.equal(tokens.verifySession(b1), 'bob', '绝不误伤其他用户');
    assert.equal(tokens.revokeAllOf(''), 0, '空用户名一条都不许清');

    // ② ApiServiceStore.disableAllOf：只停不删（台账不丢·管理员日后可逐把启用）
    const api = new AS(dir);
    api.setEnabled(true);
    const ak = api.createKey('alice', 'k1')!;
    const ak2 = api.createKey('alice', 'k2')!;
    const bk = api.createKey('bob', 'k3')!;
    assert.equal(api.disableAllOf('alice'), 2, 'alice 名下两把都要停');
    assert.equal(api.verify(ak.plainKey), null, '停用后密钥当场失效');
    assert.equal(api.verify(ak2.plainKey), null);
    assert.equal(api.verify(bk.plainKey), 'bob', '绝不误伤其他用户的密钥');
    assert.equal(api.listKeys('alice').keys.length, 2, '只翻 enabled、绝不删记录（停用不等于销毁）');
    assert.equal(api.disableAllOf('alice'), 0, '幂等：再调一次不重复计数');

    // ③ /api/v1 认账号：密钥有效但账号停用 → 401 account_disabled；恢复启用 → 放行
    const auth = new AuthService(dir, { publicMode: false });
    auth.accounts.createUser({ username: 'carol', password: 'pw123456', role: 'user' } as never);
    const ck = api.createKey('carol', 'k4')!;
    const models = new ModelStore(dir, new Vault(dir));
    const compat = createOpenAICompatRouter(api, models, undefined, undefined, undefined, undefined, undefined, auth);
    const call = () => {
      const res = mockRes(undefined);
      runRoute(compat, 'get', '/models', { headers: { authorization: 'Bearer ' + ck.plainKey }, body: {} }, res);
      return res;
    };
    assert.equal(call().statusCode, 200, '正常账号照旧放行（零回归）');
    auth.accounts.updateUser('carol', { disabled: true } as never);
    const denied = call();
    assert.equal(denied.statusCode, 401, '账号停用后这条外部通道必须当场断——这才是本组真正补的漏');
    assert.equal((denied.body as { error: { code: string } }).error.code, 'account_disabled');
    auth.accounts.updateUser('carol', { disabled: false } as never);
    assert.equal(call().statusCode, 200, '恢复启用后照旧能用（真吊销、不是永久拉黑）');

    // ④ 接线闸：级联只许挂在路由层，绝不能挂进 accounts.updateUser（批量授权也走它·挂那儿＝把在岗同事全踢下线）
    const usersSrc = fs.readFileSync(new URL('../src/users/routes.ts', import.meta.url), 'utf8');
    assert.ok(usersSrc.includes('revokeSessionsOf') && usersSrc.includes('disableApiKeysOf'), '级联参数在册');
    assert.ok(/cascadeRevoke\(req\.params\.username, patch\.disabled !== undefined \|\| patch\.expiresAt !== undefined/.test(usersSrc), 'PATCH 只在真动了 disabled/expiresAt 时才考虑级联');
    assert.ok(/deleteUser\(req\.params\.username\);[\s\S]{0,300}cascadeRevoke\(req\.params\.username, true\)/.test(usersSrc), '删号先删成功再级联');
    const accountsSrc = fs.readFileSync(new URL('../src/auth/accounts.ts', import.meta.url), 'utf8');
    assert.ok(!/revokeAllOf|disableAllOf/.test(accountsSrc), '级联绝不能下沉进 AccountStore（批量授权会误伤）');
    const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
    assert.ok(bootSrc.indexOf('new ApiServiceStore(') < bootSrc.indexOf('createUsersRouter('), 'ApiServiceStore 必须建在 /api/users 挂载之前');
    assert.ok(bootSrc.includes('auth.tokens.revokeAllOf') && bootSrc.includes('apiServiceStore.disableAllOf'), '级联真接上了（不是只写了参数没传）');
    assert.equal((bootSrc.match(/new ApiServiceStore\(/g) || []).length, 1, '密钥库只许 new 一次（两份内存态会各写各的）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T106·级联只在「人真的不可用了」时才触发：改权限/改密码/把人启用回来都绝不踢下线', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t106-cascade2-'));
  try {
    const accounts = new AccountStore(dir);
    accounts.ensureBuiltinAdmin();
    accounts.createUser({ username: 'dave', password: 'pw123456', role: 'user' } as never);
    const hits: string[] = [];
    const router = createUsersRouter(
      accounts, undefined, undefined, undefined, undefined,
      (u) => { hits.push('session:' + u); return 1; },
      (u) => { hits.push('key:' + u); return 1; },
    );
    const admin = { username: 'admin', role: 'admin', workspaceKey: 'admin', profileDir: 'default', permissions: adminPermissions() };
    const patch = (body: Record<string, unknown>) => {
      const res = mockRes(admin);
      runRoute(router, 'patch', '/:username', { params: { username: 'dave' }, body, headers: {} }, res);
      return res;
    };
    // ① 只改权限 → 一次级联都不许发生（批量授权走的就是这条，误触＝把在岗同事全踢下线）
    patch({ permissions: { studio: true } });
    assert.deepEqual(hits, [], '改权限绝不许级联');
    // ② 改密码 → 同样不级联
    patch({ password: 'newpw123456' });
    assert.deepEqual(hits, [], '改密码绝不许级联');
    // ③ 真停用 → 级联
    patch({ disabled: true });
    assert.deepEqual(hits, ['session:dave', 'key:dave'], '停用必须真吊销会话与密钥');
    hits.length = 0;
    // ④ 把人启用回来（同样动了 disabled 这一项，但人已可用）→ 绝不级联
    patch({ disabled: false });
    assert.deepEqual(hits, [], '把人恢复启用时绝不能顺手把他刚建的会话清掉');
    // ⑤ 到期日设成过去 → 级联；设成未来 → 不级联
    patch({ expiresAt: Date.now() - 86_400_000 });
    assert.deepEqual(hits, ['session:dave', 'key:dave'], '设为已过期＝人已不可用，必须级联');
    hits.length = 0;
    patch({ expiresAt: Date.now() + 86_400_000 });
    assert.deepEqual(hits, [], '把到期日往后延绝不许踢人');
    // ⑥ 删号 → 无条件级联
    const resDel = mockRes(admin);
    runRoute(router, 'delete', '/:username', { params: { username: 'dave' }, body: {}, headers: {} }, resDel);
    assert.equal(resDel.statusCode, 200);
    assert.deepEqual(hits, ['session:dave', 'key:dave'], '删号必须级联');
    // ⑦ 缺省不传级联钩子 → 逐字节旧行为（绝不抛）
    const bare = createUsersRouter(accounts);
    accounts.createUser({ username: 'erin', password: 'pw123456', role: 'user' } as never);
    const res2 = mockRes(admin);
    runRoute(bare, 'patch', '/:username', { params: { username: 'erin' }, body: { disabled: true }, headers: {} }, res2);
    assert.equal(res2.statusCode, 200, '没接级联钩子时照旧工作（向后兼容）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
