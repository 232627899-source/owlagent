/**
 * 回归门禁·按域拆分（T51·2026-09-03）：本文件自原 test/regression.test.ts **纯搬移**而来（网络/代理/VPN/fetch 类）。
 * test 块一字未改；文件头 import 区整体照搬（允许多余）；共享 helper 在 test/regression-helpers.ts。
 * 运行：在 apps/backend 下 `npm test`（或 `npx tsx --test test/regression-net.test.ts`）。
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


// —— 界面可配代理（2026-09-01·云服务器海外访问闭环）：管理员在「使用体验→网络代理」显式配代理——
//    链路优先级：界面设置 → 环境变量 → 注册表；公开模式只挡「自动继承」、挡不住管理员显式配置——
test('界面可配代理：链路优先级/规整/清除/公开模式显式生效/路由仅管理员', async () => {
  const { initProxyConfig, setUiProxy, getUiProxy, getSystemProxy, proxyStatus } = await import('../src/core/proxy.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-proxy-'));
  const savedEnv = process.env.HTTPS_PROXY;
  const savedPublic = process.env.OWLAGENT_PUBLIC_MODE;
  // 代理环境变量一共四个名字都会被认；本条只摆弄 HTTPS_PROXY，另外三个要先清掉、收尾再还原——
  // 否则跑测试的这个壳里碰巧带着别的（比如 HTTP_PROXY），「公开模式清除后无代理」那一步量到的就是外面的环境。
  const OTHER_PROXY_ENV = ['https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
  const savedOther = OTHER_PROXY_ENV.map((k) => [k, process.env[k]] as const);
  for (const k of OTHER_PROXY_ENV) delete process.env[k];
  try {
    initProxyConfig(dir);
    // ① 空配置 → 落环境变量链
    process.env.HTTPS_PROXY = 'http://env-proxy:8888';
    delete process.env.OWLAGENT_PUBLIC_MODE;
    assert.strictEqual(getSystemProxy(), 'http://env-proxy:8888', '未配界面代理时走环境变量');
    // ② 界面设置优先于环境变量 + 无协议头自动补 http://
    setUiProxy('127.0.0.1:7890');
    assert.strictEqual(getUiProxy(), 'http://127.0.0.1:7890', '无协议头自动补 http://');
    assert.strictEqual(getSystemProxy(), 'http://127.0.0.1:7890', '界面设置必须优先于环境变量');
    assert.strictEqual(proxyStatus().source, 'ui');
    // ③ 落盘持久化：重新 init 仍在
    initProxyConfig(dir);
    assert.strictEqual(getUiProxy(), 'http://127.0.0.1:7890', '设置必须落盘（重启仍在）');
    // ④ 公开模式：管理员显式配置照样生效（公开模式只挡「自动继承系统代理」，挡不住显式意图）
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    delete process.env.HTTPS_PROXY;
    assert.strictEqual(getSystemProxy(), 'http://127.0.0.1:7890', '公开模式下界面显式配置必须生效（云端闭环）');
    // ⑤ 清除 → 回退（公开模式→无代理）
    setUiProxy('');
    assert.strictEqual(getUiProxy(), null, '空串＝清除');
    assert.strictEqual(getSystemProxy(), null, '公开模式清除后无代理');
  } finally {
    setUiProxy('');
    if (savedEnv === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = savedEnv;
    if (savedPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE; else process.env.OWLAGENT_PUBLIC_MODE = savedPublic;
    for (const [k, v] of savedOther) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // ⑥ 路由钉：GET/PUT 都有 + 非管理员 403 + 格式校验
  const src = fs.readFileSync(new URL('../src/chat/system-routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/r\.get\('\/system\/proxy'/.test(src), '必须有 GET /system/proxy');
  assert.ok(/r\.put\('\/system\/proxy'/.test(src), '必须有 PUT /system/proxy');
  assert.ok(/仅管理员可设置代理/.test(src) && /仅管理员可查看代理设置/.test(src), '代理路由必须仅管理员');
  assert.ok(/代理地址格式不对/.test(src), '必须有格式校验（防乱填）');
});

// ★T108 保险库三件之二：带账号口令（user:pass@）的代理进保险库，纯 host:port 明文照旧（可读性优先、也没凭据可泄）。
test('界面可配代理·凭据入保险库：带口令的加密落盘 / 纯地址明文照旧 / 老明文自动迁移且值不变', async () => {
  const { initProxyConfig, setUiProxy, getUiProxy } = await import('../src/core/proxy.js');
  const { Vault, setActiveVault } = await import('../src/core/vault.js');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t108-proxy-')));
  const cfg = path.join(dir, 'proxy-config.json');
  const WITH_CRED = 'http://alice:s3cr3t@proxy.example:8080';
  try {
    setActiveVault(new Vault(dir));
    initProxyConfig(dir);
    // ① 带账号口令 → 密文落盘，原文里一个字节的凭据都找不到
    setUiProxy(WITH_CRED);
    let raw = fs.readFileSync(cfg, 'utf8');
    assert.ok(!raw.includes('s3cr3t'), '落盘原文绝不许出现口令');
    assert.ok(!raw.includes('alice:'), '落盘原文绝不许出现账号');
    let j = JSON.parse(raw) as { proxy?: string | null; proxyEncrypted?: string };
    assert.ok(j.proxyEncrypted, '带凭据的代理必须写成 proxyEncrypted');
    assert.equal(j.proxy, undefined, '不许再写明文 proxy 字段');
    // ② 重新加载 → 解回原值（能力一分不减）
    initProxyConfig(dir);
    assert.strictEqual(getUiProxy(), WITH_CRED, '重启后必须解回原代理（能力零损失）');
    // ③ 纯 host:port → 照旧明文（可读性优先，没有凭据可泄）
    setUiProxy('127.0.0.1:7890');
    raw = fs.readFileSync(cfg, 'utf8');
    j = JSON.parse(raw) as { proxy?: string | null; proxyEncrypted?: string };
    assert.strictEqual(j.proxy, 'http://127.0.0.1:7890', '纯地址照旧明文');
    assert.equal(j.proxyEncrypted, undefined, '纯地址不必加密');
    // ④ 老版本落的明文（带口令）→ 启动时自动迁移成密文，getUiProxy 值一字不变
    fs.writeFileSync(cfg, JSON.stringify({ proxy: WITH_CRED }), 'utf8');
    initProxyConfig(dir);
    raw = fs.readFileSync(cfg, 'utf8');
    assert.ok(!raw.includes('s3cr3t') && !raw.includes('alice:'), '迁移后盘上不许再留明文凭据');
    assert.ok((JSON.parse(raw) as { proxyEncrypted?: string }).proxyEncrypted, '迁移必须写成密文');
    assert.strictEqual(getUiProxy(), WITH_CRED, '迁移前后代理值必须一模一样');
    // ⑤ 解不开（主钥换过）→ 当没配，但**绝不改写文件**（主钥日后从 .vault-key.bak 恢复还能用回来）
    const before = fs.readFileSync(cfg, 'utf8');
    const otherDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t108-proxy2-')));
    try {
      setActiveVault(new Vault(otherDir));
      initProxyConfig(dir);
      assert.strictEqual(getUiProxy(), null, '解不开就当没配（绝不拿一串乱码去连）');
      assert.strictEqual(fs.readFileSync(cfg, 'utf8'), before, '解不开时文件必须逐字符未变');
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  } finally {
    setUiProxy('');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 网络分流·白名单（用户 2026-06-30 明令：除 OpenAI 与 Anthropic 两家海外模型外，
//    其他国内大模型都不要走 VPN 代理）。后端 smartFetch（模型探测）走 shouldProxy。
//    真机故障：同事 DeepSeek 没开 VPN 也连不上——旧黑名单把没列名单的国产域名误判成"该走代理"。
test('网络分流·白名单：仅 OpenAI、Anthropic 海外大模型走代理，其余（含 DeepSeek）一律直连', () => {
  // 海外大模型（自带 API）→ 走代理
  for (const u of [
    'https://api.openai.com/v1/chat/completions', // 自带 OpenAI Key
    'https://api.anthropic.com/v1/messages', // Anthropic API
  ]) {
    assert.equal(shouldProxy(u), true, `海外大模型应走代理：${u}`);
  }
  // ★核心回归：DeepSeek 及其它国产/本地大模型 → 一律直连（绝不走代理）
  for (const u of [
    'https://api.deepseek.com/v1/chat/completions', // 正是真机故障那条
    'https://ark.cn-beijing.volces.com/api/v3/chat/completions', // 火山方舟
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', // 通义
    'https://open.bigmodel.cn/api/paas/v4/chat/completions', // 智谱
    'https://api.moonshot.cn/v1/chat/completions', // Kimi
    'http://localhost:11434/v1/chat/completions', // 本地 Ollama
  ]) {
    assert.equal(shouldProxy(u), false, `国产/本地大模型绝不走代理：${u}`);
  }
  // 严格后缀匹配：李鬼域名（前缀粘连 / 加坏后缀）绝不被误判成"该走代理"
  for (const u of [
    'https://openai.com.evil.cn/x', // 加坏后缀
    'https://notopenai.com/x', // 前缀粘连
    'https://fakeanthropic.com/x', // 前缀粘连
    'https://anthropic.com.evil.cn/x', // anthropic.com 被加坏后缀
  ]) {
    assert.equal(shouldProxy(u), false, `李鬼域名绝不走代理（严格后缀匹配）：${u}`);
  }
  // 认不出的 URL → 直连（最保守，绝不把认不出的塞进代理）
  assert.equal(shouldProxy('not a url'), false, '认不出的 URL 按非海外（→直连）');
});

// ── 中转站（第三方代理站 / one-api 聚合）大模型：和国产大模型同等待遇——一律直连、绝不走 VPN 代理
//    （用户 2026-07-05 明令核查「中转站的大模型，不走 VPN 网络代理，和国内的大模型一样」）。
//    中转站转售 GPT/Claude，模型名照样叫 gpt-4o/claude-*，但接入地址是它自己的第三方域名（国内可直连、本不需 VPN）。
//    分流只认**接入地址的域名**、从不看模型名：域名再像 openai（前缀粘连 / 当子域标签 / 把 openai.com 当子串），
//    只要不是白名单五家的根域或子域就判直连。谁日后手滑改成「按模型名 gpt-*/claude-* 走代理」，中转站就会被误塞代理——本闸红。
test('网络分流·中转站直连：转售 GPT/Claude 但接入地址是第三方域名的中转站，一律直连（只认域名、不看模型名）', () => {
  for (const u of [
    'https://api.openai-sb.com/v1/chat/completions', // "openai" 前缀粘连的中转站
    'https://openai.acheng.me/v1/chat/completions', // "openai" 只是第三方域名的一个子域标签
    'https://api.openai.com.cn/v1/chat/completions', // 含完整 "openai.com" 子串、却是第三方 .com.cn
    'https://oneapi.example.com/v1/chat/completions', // 通用 one-api 聚合站（名字里压根没 openai）
    'https://api.gptgod.online/v1/chat/completions', // "gpt" 中转站、冷门后缀
    'https://claude.example.com/v1/messages', // 转售 Claude 的中转站（第三方域名）
  ]) {
    assert.equal(shouldProxy(u), false, `中转站接入地址是第三方域名→直连（只认域名、不看转售什么模型）：${u}`);
  }
});

// ── 代理白名单·跨端一致（DRY 焊死）：引擎 net.py 的 PROXY_DOMAINS 与后端 proxy.ts 的 PROXY_DOMAINS 必须逐字相同。
//    两处各写一份（跨 Python/TS 语言边界、没法直接共享一个常量），注释里也都写着「与另一处保持一致」——但一致性此前
//    只靠人肉。谁给其中一处加了一家新的海外大模型、或改了域名、却忘了同步另一处，就会「探测走一条路、真调用走另一条路」：
//    后端探测(models/routes)判该走代理、引擎实际对话却直连（连不上），或反之——最难查的无声失效。这条把两份名单都读出来
//    解析成集合逐一对齐，改一处漏改另一处当场红；附一份冻结基线当人肉提示：动这份白名单＝放行「走 VPN 代理」的安全敏感改动。
test('网络分流·代理白名单跨端一致：引擎 net.py 与后端 proxy.ts 的 PROXY_DOMAINS 完全相同（改一处必同步另一处）', () => {
  const enginePy = fs
    .readFileSync(new URL('../../../engine/owlagent_engine/net.py', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const proxyTs = fs
    .readFileSync(new URL('../src/core/proxy.ts', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');

  // 从「PROXY_DOMAINS = 开括号 … 配对闭括号」之间抠出所有**带引号**的域名字面量。
  // 注释里的裸域名（如 auth.openai.com）不带引号、不会被误收；定义之前那句注释里带引号的 "openai.com.evil.cn"
  // 在 marker 起点之前、也被切掉——故只会收到名单本体那几家。
  const grab = (src: string, marker: string, close: string): Set<string> => {
    const i = src.indexOf(marker);
    assert.ok(i >= 0, `没找到 ${marker}——PROXY_DOMAINS 定义被改名/挪走了？本闸需同步`);
    const end = src.indexOf(close, i + marker.length);
    assert.ok(end > i, `${marker} 之后没找到配对的 ${close}——结构变了，本闸需同步`);
    const block = src.slice(i, end);
    const set = new Set([...block.matchAll(/['"]([a-z0-9.\-]+)['"]/g)].map((m) => m[1]));
    // 兜底：解析太少多半是抠取逻辑被结构变更打断，宁可红也别空跑假绿
    assert.ok(set.size >= 2, `从 ${marker} 只解析到 ${set.size} 个域名，明显偏少——解析逻辑可能失效，请核对本闸`);
    return set;
  };

  const engineSet = grab(enginePy, 'PROXY_DOMAINS = (', ')');
  const backendSet = grab(proxyTs, 'PROXY_DOMAINS = [', ']');

  // 核心：两端逐字一致（改一处漏改另一处→这里报出差集，一眼看到谁多谁少）
  assert.deepEqual(
    [...engineSet].sort(),
    [...backendSet].sort(),
    `引擎 net.py 与后端 proxy.ts 的 PROXY_DOMAINS 不一致——改一处必须同步另一处（否则探测与真调用分流不同、无声连不上）。` +
      `引擎独有=[${[...engineSet].filter((d) => !backendSet.has(d))}]；后端独有=[${[...backendSet].filter((d) => !engineSet.has(d))}]`,
  );

  // 冻结基线（人肉提示）：增删「走 VPN 代理」的海外大模型是安全敏感改动，理应两处源码 + 本基线一起动才算数。
  const EXPECT = ['anthropic.com', 'openai.com'];
  assert.deepEqual(
    [...engineSet].sort(),
    EXPECT,
    `代理白名单相较基线变了——请确认这是有意增删海外大模型：①同步 net.py 与 proxy.ts 两处源码 ②刷新本测试 EXPECT 基线，都做齐再交付。当前=[${[...engineSet].sort()}]`,
  );
});

// —— 剪辑器·预览轻量代理（用户 2026-07-21「预览播放老是卡·彻底解决」）——
//   后端 studio/preview-proxy.ts：720p H.264 缓存（.preview-cache 隐藏夹·mtime 判新鲜·失败冷静期·临时文件原子改名）；
//   路由 GET /preview-proxy（缓存好直接发·没好 302 放原片并后台转码）+ POST /preview-proxy/prepare（前端载入素材即预热）；
//   前端 studioPreviewSrc 把预览元素改指代理（导出/取字节仍用原片）。
test('预览轻量代理·缓存路径/新鲜度/可代理类型（preview-proxy 真跑+前后端接线）', async () => {
  const PP = await import('../src/studio/preview-proxy.js');
  const os = await import('node:os');
  const path2 = await import('node:path');

  // ① 可代理类型：webm/mkv/mov/mp4 等视频才转；图片/音频/字幕不转
  assert.ok(PP.isProxyableVideo('/x/a.webm') && PP.isProxyableVideo('/x/b.MKV') && PP.isProxyableVideo('/x/c.mp4'), '视频才进代理');
  assert.ok(!PP.isProxyableVideo('/x/a.png') && !PP.isProxyableVideo('/x/b.mp3') && !PP.isProxyableVideo('/x/c.srt'), '非视频绝不进代理');

  // ② 缓存落在媒体根的 .preview-cache 隐藏夹（绝不挨着原片放→免污染「我的录像」列表）；同相对路径→同名（重转覆盖不留孤儿）
  const root = fs.mkdtempSync(path2.join(os.tmpdir(), 'owl-pp-'));
  const src = path2.join(root, 'u', 'recordings', 'r1.webm');
  fs.mkdirSync(path2.dirname(src), { recursive: true });
  fs.writeFileSync(src, 'fake');
  const c1 = PP.previewCachePath(root, src);
  assert.ok(c1.includes('.preview-cache'), '缓存必须在 .preview-cache 隐藏夹');
  assert.ok(!c1.startsWith(path2.join(root, 'u')), '★缓存绝不在用户录像夹里（否则混进「我的录像」列表）');
  assert.strictEqual(PP.previewCachePath(root, src), c1, '同一源→同一缓存名（重转覆盖·不留孤儿）');

  // ③ 新鲜度：缓存不存在/空文件/旧于源＝不新鲜；缓存新于源＝新鲜
  assert.equal(PP.previewCacheFresh(src, c1), false, '缓存不存在→不新鲜');
  fs.writeFileSync(c1, 'x');
  assert.equal(PP.previewCacheFresh(src, c1), true, '缓存新于源→新鲜');
  const past = Date.now() - 60_000;
  fs.utimesSync(c1, new Date(past), new Date(past));
  fs.utimesSync(src, new Date(), new Date());
  assert.equal(PP.previewCacheFresh(src, c1), false, '缓存旧于源（源换过新）→不新鲜·会重转');

  // ④ ensurePreviewProxy 对坏源如实 false（不抛·冷静期内不重锤）
  const ok = await PP.ensurePreviewProxy(root, path2.join(root, 'u', 'recordings', '不存在.webm'));
  assert.strictEqual(ok, false, '源不存在→如实 false 绝不假装');
  const again = await PP.ensurePreviewProxy(root, path2.join(root, 'u', 'recordings', '不存在.webm'));
  assert.strictEqual(again, false, '冷静期内重试也如实 false（防抖锤）');

  // ⑤ 后端路由接线钉死
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8');
  assert.ok(routesSrc.includes("r.get('/preview-proxy'"), '必须有 GET /preview-proxy');
  assert.ok(routesSrc.includes("r.post('/preview-proxy/prepare'"), '必须有 POST /preview-proxy/prepare');
  assert.ok(routesSrc.includes('resolveUrlToPath'), '必须只认同源媒体地址（防穿越）');
  assert.ok(routesSrc.includes('res.redirect(302, src)'), '没转好必须 302 放原片（第一次播放绝不等待）');
  // ★用户 2026-07-22 真机坑「打开工程点播放没反应、画中画全黑」：GET 绝不能再挂 requireAuth（<video> 带不了令牌→401 把预览挡死）——
  //   必须与 /api/media 同款：本地模式放行、公开模式认 httpOnly 媒体 cookie + 属主闸。
  assert.ok(!/r\.get\('\/preview-proxy',\s*requireAuth/.test(routesSrc), '★GET /preview-proxy 绝不挂 requireAuth（<video> 无从带令牌·挂了就 401 黑屏）');
  assert.ok(routesSrc.includes('ownerFromToken') && routesSrc.includes('MEDIA_SESSION_COOKIE'), '公开模式必须认 httpOnly 媒体 cookie（与 /api/media 同口径）');
  assert.ok(routesSrc.includes('auth?.publicMode'), '必须只在公开模式做属主闸（本地模式单机可信放行）');
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  assert.ok(/createStudioRouter\([^)]*auth\)\)/.test(bootSrc), 'bootstrap 必须把 auth 传进 createStudioRouter（预览代理公开模式属主闸要用）');

  // ⑥ 前端接线钉死：预览元素走代理·导出仍用原片·载入素材即预热
  const apiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8');
  assert.ok(apiSrc.includes('studioPreviewSrc') && apiSrc.includes('/api/studio/preview-proxy?src='), '前端必须有 studioPreviewSrc 指代理');
  assert.ok(apiSrc.includes('/api/studio/preview-proxy/prepare'), '前端必须有预热');
  const editorSrc = readStudioEditorSrc();
  assert.ok(editorSrc.includes('studioPreviewSrc') && editorSrc.includes('warmStudioPreview'), '编辑器预览必须走代理+预热');
  assert.ok(!/v\.dataset\.curMat = url;\s*\n\s*v\.src = url;/.test(editorSrc), '底轨正班播放器绝不允许再放原片直链（必须经代理）');
  assert.ok(!/sb\.dataset\.curMat !== url\) \{ sb\.dataset\.curMat = url; sb\.src = url;/.test(editorSrc), '底轨备机绝不允许再放原片直链（必须经代理）');
  // 双保险：代理取不到时必须有一次性退回原片的兜底（onPreviewMediaError / applyPreviewSrc 的 onErr）
  assert.ok(editorSrc.includes('onPreviewMediaError'), '画中画/模糊背景必须有代理失败退回原片的兜底');
  assert.ok(/onErr[\s\S]{0,200}v\.src = url;/.test(editorSrc), '底轨正班必须有代理失败退回原片的兜底');
});

// —— T114 代理逐轮/逐句跟随（2026-09-05）：三条**常驻**长工的 spawn env 起来就冻住了——
//    用户在设置页改了代理，不重启后端，那几条路永远还用旧代理（翻译一直连不上却查不出原因）。
//    修法统一走 payload._env（chat_serve / translate_serve 逐行应用并回收），四处一处都不许漏。
test('T114 代理逐轮跟随：常驻对话/取文本/翻译长工三条路都经 payload._env 下发；引擎两侧同一套应用与回收写法', () => {
  // 2026-10-18 架构审查 A1 第二刀：这三处「有代理才带」的手写收敛到 core/proxy.ts 的 engineEnv()。
  //  口径没变（仍然是**每次调用时**取代理），但源码形状变了——断言改钉那处真源，强度不减：
  //    · engineEnv 的默认参数是 `= getSystemProxy()`（调用时才求值，绝不允许提前冻住）；
  //    · 仍是「有值才带、无值不带」，引擎据此回收上一轮的代理；
  //    · 三条路都必须走 engineEnv，谁绕开谁红。
  const proxySrc = fs.readFileSync(new URL('../src/core/proxy.ts', import.meta.url), 'utf8');
  assert.ok(
    /proxy: string \| null = getSystemProxy\(\)/.test(proxySrc)
      && /\.\.\.\(proxy \? \{ OWLAGENT_PROXY: proxy \} : \{\}\)/.test(proxySrc),
    'engineEnv 必须每次调用时取当前代理（默认参数求值），且有值才带、无值不带（引擎据此回收）',
  );
  const jobs = readChatJobsSrc();
  assert.match(jobs, /_env: engineEnv\(/, '常驻对话 payload 的 _env 必须走统一构造（engineEnv）');
  const engineRun = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.match(engineRun, /_env: engineEnv\(\)/, '取文本常驻工位必须逐轮带代理');
  assert.doesNotMatch(engineRun, /_env:[\s\S]{0,120}?OWLAGENT_FS_ROOT/, '两工位跨用户共用：_env 绝不许带按用户/按对话的键（越界红线）');
  const engineVoice = fs.readFileSync(new URL('../src/core/engine-voice.ts', import.meta.url), 'utf8');
  assert.match(engineVoice, /_env: engineEnv\(\)/, '翻译长工必须逐句带代理');
  assert.doesNotMatch(engineVoice, /_env:[\s\S]{0,120}?OWLAGENT_FS_ROOT/, '翻译长工按语言对全局共用：同样不许带按用户的键');
  const cliVoice = fs.readFileSync(new URL('../../../engine/owlagent_engine/cli_voice.py', import.meta.url), 'utf8');
  assert.match(cliVoice, /applied_env - set\(env_patch\)/, 'translate-serve 必须与 chat-serve 同一套 env 应用与回收写法（别另发明）');
  const cliChat = fs.readFileSync(new URL('../../../engine/owlagent_engine/cli_chat.py', import.meta.url), 'utf8');
  assert.match(cliChat, /applied_env - set\(env_patch\)/, 'chat-serve 那一套仍在（两侧同源）');
});
