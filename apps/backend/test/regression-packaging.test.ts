/**
 * 回归门禁·按域拆分（T51·2026-09-03）：本文件自原 test/regression.test.ts **纯搬移**而来（打包/资源清单/依赖对账/启动器类）。
 * test 块一字未改；文件头 import 区整体照搬（允许多余）；共享 helper 在 test/regression-helpers.ts。
 * 运行：在 apps/backend 下 `npm test`（或 `npx tsx --test test/regression-packaging.test.ts`）。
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
import ts from 'typescript'; // 退出钩子审计（auditExitHook）用：判据跑在测试进程里，直接上 AST，不再用白名单正则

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



// —— 升级方案 4.10 验收口径（2026-08-22）：超大模块「零新增、热点不再长」。
//    已知 10 个热点按现值 +5% 封顶（真要再长就必须有意识改本基线、写清理由）；其余任何生产源码文件不得超 3500 行。
test('超大文件门禁（升级方案 4.10）：热点封顶零增长、零新增超 3500 行生产文件', () => {
  const HOTSPOT_CAPS: Record<string, number> = {
    // （2026-08-23 大拆分日收官：把封顶从历史高位收紧到当日瘦身后的水位 +5%——今日成果永久锁定，
    //   这些文件要再长就必须有意识更新本基线；拆出的族模块一律走 3500 新文件红线。）
    'engine/owlagent_engine/tools.py': 4127, // 3930 + 5%（2026-09-22 只出 side 事件工具族拆 sidetools + 抠图族拆 cutouttools·4198→3930 再锁水位）；此前：4025 + 5%（2026-08-25 第十九族产出镜像拆 convmirror·4141→4025 再锁水位）
    'apps/frontend/src/views/ChatHome.vue': 10193, // 9707 + 5%（2026-08-25 朗读族拆 speakrun + 语音输入族拆 micinput + 草稿/会话增删改接线下沉·10746→9707 再锁水位）
    'engine/owlagent_engine/pptxgen.py': 7115, // 6776 + 5%（2026-08-24 第五族版式族拆 pptxlayout·8111→6776 再锁水位）
    'apps/frontend/src/components/StudioEditor.vue': 6951, // 6620 + 5%（2026-08-25 元信息/格式化族拆 studiometa+studioformat·6917→6620 再锁水位）
    'apps/frontend/src/components/SkillsPanel.vue': 5252, // 5001 + 5%（2026-08-25 第五族推荐目录拆 skillrecommend·5145→5001 再锁水位）
    'engine/owlagent_engine/cli.py': 573, // 546 + 5%（2026-08-30 冷启动收口：_LAZY_ATTRS 惰性再导出映射 + 修死 import·514→546 实测再锁；此前 540=514+5%〔2026-08-24 argparse 全命令登记族拆 cli_parser·1183→514〕）
    'apps/frontend/src/components/RpaPanel.vue': 5123, // 4879 + 5%（纯逻辑拆 utils/rpaformat）
    'apps/frontend/src/components/ModelManager.vue': 2606, // 2026-10-19 有意识抬 2601+5（审查 P2-3 模型列表折叠：默认 12 个 + 「其余 N 个」+ 当前模型永远露出）；前史：2567=2444+5%（2026-08-25 媒体参数配置族拆 mediacfg·2611→2444 首次立水位）。**下次再涨必须先拆，不再抬**。
    'apps/backend/src/rpa/routes.ts': 947, // 942→947 有意识抬基线（2026-09-05 T105：RPA 执行口接作业身份——buildCapabilityPayload 里多一个 job_id 字段 + 一行 import，其余全是说清「为什么不接就会把 RPA 的 browser.* 步骤在云端整片挡死」的注释；这是接线、拆无可拆，绝不为压行数删注释或砍字段）；897 + 5% 前史（2026-08-25 模板/录制/通知周报三族拆 routes-templates+recording+notify·1162→897 首次立水位）
    'engine/owlagent_engine/agent.py': 1893, // 1868→1893 有意识抬基线（2026-10-17 文档格式/推理强度：_one_openai_call 多一条 extra_params 合并 + 降级重试的 _drop_optional/_NO_REASONING_URLS 判定共 25 行，都是三条协议循环里的接线，拆无可拆）；
    'engine/owlagent_engine/cli_studio.py': 1711, // 1629 + 5%（2026-08-25 十二骨架归一后·裁剪/变速/截帧/烧字幕四件带参版再归一·1702→1629 再锁水位）
    'apps/backend/src/skills/store.ts': 2560, // 2026-10-19 有意识抬 2547+13（不变式/领域两段切分：渲染处加分支与注释；切分本体在 skills/split.ts） // 2425 + 5%（2026-08-25 第三族导出/导入/复制拆 package·2732→2425 再锁水位；此前两族＝洞察族 skillinsights + 版本族 versions）
    'engine/owlagent_engine/screencut.py': 1570, // 1495 + 5%（2026-08-27 第三族快操作拆 screenops·2426→1495 再锁水位；前两族＝区间数学 screencut_spans·滤镜图谱 screencutfilters）
    'engine/owlagent_engine/screenops.py': 1012, // 963 + 5%（2026-08-27 从 screencut 拆出·快操作族首锁）
    'apps/backend/src/chat/routes.ts': 1520, // 1480→1493 有意识抬基线（2026-10-17 文档格式：chat 与 /export 两处把 brandStyle 一并交给 resolveDocFormat（页眉 LOGO 取品牌那张）+ 系统提示注入写作风格 13 行，路由层接线拆无可拆）；
    'apps/backend/src/studio/routes.ts': 1195, // 1175→1195 有意识抬基线（2026-09-12 审查发现①③：接收器挂死修复（提前收尾销毁写流·防永挂）+ peelParamsHeader 参数体首行剥取器（撞 16KB 头上限的根治）+ 两路取参合并——都是路由层接线、拆无可拆，绝不为压行数删注释）；1119 + 5% 前史（2026-08-25 上传前言九处归一 studio/upload·2020→1119 再锁水位）
'apps/backend/src/chat/jobs.ts': 2310, // 2026-10-22 有意识抬 2302（PPT 格式随负载下发：payload 类型 + 1 行注释 + 1 行字段）；接线本体在 chat/doc-format.ts // 2026-10-21 有意识抬 2084+36（在飞工具留痕：类型 2 行 + 记账 6 行 + 收尾报告 20 行；纯拼串在 chat/interrupted-tools.ts）（经验注入补 journal 留痕：journalWrite + 空行）；接线本体仍在 chat/job-lessons.ts（Harness² 借鉴：经验账本接线——注入与收尾记账各一处薄调用；接线本体在 chat/job-lessons.ts，下次再涨必须先拆）；前史：    'apps/backend/src/chat/jobs.ts': 2044, // 2026-10-19 有意识抬 2039+5（审查 P1-4 诊断：计划收口三态日志 + 「有计划却没走收口」告警；根因修好后这几行应回落、基线随之收紧）；前史：2014= // 2000→2014 有意识抬基线（2026-09-11 Z-02：确认闭环修「插话误吞待确认」——新增 peekPendingConfirm（只读不取清）13 行含注释；待确认语义修正属于这个 Map 的归属文件，拆无可拆，绝不为压行数删注释）；1904 + 5% 前史（2026-08-25 无进度看门狗两处归一·1873→1
    'apps/backend/src/channels/wechat-gateway.ts': 1614, // ★2026-10-18 P2-2 回收：1830 是 engine-chat 拆出前的旧水位（拆完一直没回收，白留 216 行余量）；按当日实测 1613 行（门禁口径 1614）收紧——棘轮只许降，先把虚位收掉
    'apps/backend/src/memory/store.ts': 1732, // 2026-11-20 有意识抬 1730（三维动画格式：import + 字段 + 子存储各一行共 3 行，是能接进记忆库的最小接线——比 docFormat / pptFormat 的 get/set/reset/isCustomized 薄壳还少；读写实现本体在 memory/animation-format.ts） // 2026-10-22 有意识抬 1719（PPT 格式：字段 + get/set/reset/isCustomized 五段，与 docFormat 同构）；读写实现本体在 memory/pptformat.ts // 1645→1683 有意识抬基线（2026-10-17 文档格式：新增 docFormat 字段 + get/set/reset/isCustomized 四个薄壳共 38 行（schema 与归一已单独在 memory/docformat.ts），落盘读写本就归这个 store，拆无可拆）；
    'apps/backend/src/models/store.ts': 995, // 970→995 有意识抬基线（2026-10-17 推理强度：chatReasoning 的读写与 publicProvider 归一 25 行（档位/参数表已单独在 models/reasoning.ts），持久化归这个 store，拆无可拆）；
  };
  const NEW_FILE_LIMIT = 3500;
  const roots: Array<[string, RegExp]> = [
    ['engine/owlagent_engine', /\.py$/],
    ['apps/backend/src', /\.ts$/],
    ['apps/frontend/src', /\.(ts|vue)$/],
  ];
  const offenders: string[] = [];
  let scanned = 0;
  const walk = (abs: string, rel: string, re: RegExp): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return; // 目录不在（裁剪环境）跳过
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === 'dist' || e.name === '__pycache__') continue;
        walk(path.join(abs, e.name), `${rel}/${e.name}`, re);
      } else if (re.test(e.name)) {
        scanned += 1;
        const relPath = `${rel}/${e.name}`;
        const lines = fs.readFileSync(path.join(abs, e.name), 'utf8').split('\n').length;
        const cap = HOTSPOT_CAPS[relPath];
        if (cap !== undefined) {
          if (lines > cap) offenders.push(`${relPath} 热点超长：${lines} 行 > 封顶 ${cap}（要长就先拆分或有意识更新基线）`);
        } else if (lines > NEW_FILE_LIMIT) {
          offenders.push(`${relPath} 新增超大文件：${lines} 行 > ${NEW_FILE_LIMIT}（方案 4.10 零新增口径——请按功能域拆分）`);
        }
      }
    }
  };
  for (const [rel, re] of roots) walk(fileURLToPath(new URL('../../../' + rel + '/', import.meta.url)), rel, re);
  assert.ok(scanned > 300, `门禁必须真扫到文件（实测 ${scanned} 个）——扫不到=门禁空转（防路径漂移造假绿）`);
  assert.deepEqual(offenders, [], '超大文件门禁被触发：\n' + offenders.join('\n'));
});

// —— 第二份升级方案「第 4-5 天·运行作用域清单」（2026-08-22）：后端全部 定时器/子进程/监听 点登记造册——
//    新增任何一个点都必须有意识地更新本清单（写清这个新资源谁在什么时候释放），否则门禁红。
//    这是「资源所有权」的第一步：先让每一处资源点可见、变动自觉；统一生命周期控制器按方案节奏另行评审。
test('运行资源清单门禁：后端 定时器/子进程/监听 逐文件登记，新增资源点必须有意识更新清单', () => {
  const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));
  // 登记册（2026-08-22 盘点真值）：file → { setInterval, spawn(含 spawnSync/execFile), listen } 的处数。
  // 改这里要有意识：新增资源点 = 新一份「谁在何时释放它」的责任。
  const REGISTRY: Record<string, { interval?: number; spawn?: number; listen?: number }> = {
    'admin/backup-scheduler.ts': { spawn: 1 }, // T96 仓库快照：唯一一处 execFile（runGit 统一出口，跑 git bundle/diff/ls-files·10 分钟超时·收完即回；绝不推远端）
    'apiservice/routes.ts': { spawn: 1 },
    'channels/feishu-gateway.ts': { spawn: 2 }, // spawn②=语音条 opus 转码 ffmpeg（2026-08-31·toOpus：60s execFile 超时即杀·临时文件 finally 清；①=STT 的 toPcm16k）
    'channels/wechat-gateway.ts': { interval: 1 }, // spawn 随引擎对话驱动族拆到 engine-chat.ts（2026-08-30）；interval=生成中「正在输入」心跳（引擎返回即 clearInterval）
    'channels/dingtalk-gateway.ts': { interval: 1 }, // 客户端心跳（2026-09-19）：连上起、每 20 秒发一个协议层 ping 帧；连接断开 / 停连接（onConnStop）/ 换新连接三处都清并置空
    'channels/engine-chat.ts': { spawn: 1 }, // 引擎对话驱动族（2026-08-30 从 wechat-gateway 拆出）：spawnEngineChat 的引擎 chat 子进程（收完事件即退出·runEngineChat finally 释放公平闸名额）
    'channels/wecom-gateway.ts': { interval: 1, spawn: 1 }, // spawn=语音条 amr 转码 ffmpeg（2026-08-31·60s 超时强杀+exit 即释·临时文件 finally 清）
    'chat/jobs.ts': { interval: 2, spawn: 1 }, // 仅保留单次聊天进程。自动记忆提取复用 runEngineOnce 的并发、超时与回收逻辑。
    'chat/job-restore.ts': { interval: 1 }, // P1-5 盘上作业留档的运行期清理（2026-10-18 审查）：每小时一拍，尺同启动扫描（已送达 1 天 / 未接走 7 天 / 坏文件就地清）；定时器 unref，manager 不持有也绝不拖住进程退出
    'chat/worker-pool.ts': { interval: 1, spawn: 1 }, // 常驻对话工作进程池族（2026-09-05 T114 从 jobs.ts 拆出即登记·拆分必登记）：spawn=按用户一个 chat-serve 常驻进程（unref 全家·关停链 taskkill /T 收树·pid 台账 trackEngineChild 自注销）；interval=空闲回收巡检（60s 一拍·只杀 busy=false 且空闲超 TTL 的·已 unref·OWLAGENT_CHAT_WORKER_IDLE_MS=0 则压根不起）
    'chat/media-prep.ts': { spawn: 1 }, // 作业内媒体预处理族（2026-08-24）：genDocxFromMarkdown 引擎子进程（docgen·跑完即退）
    'chat/routes.ts': { interval: 1, spawn: 2 },
    'chat/system-routes.ts': { spawn: 3 }, // T91 开机自启双写：spawn①=runSync 同步壳（调 register-autostart.ps1 注册/反注册、查计划任务·30s 超时收完即回）、②=一键拉起监督器（detached+unref·此后由监督器自带的单例锁与停止旗标管生命周期）；③=P4 健康读数查计划任务的**异步**版 taskStateAsync（2026-09-08 补：execFile·5s 超时·超时即掐断并落 unverified。刻意不复用①——①的 30s 同步等待跑在 async handler 里会顶满事件循环看门狗 OWLAGENT_LOOP_STALL_MS 的默认 30s，反而把后端弄重启）
    'core/engine-once.ts': { spawn: 1 }, // 图片、PPT、文档换图和视频解析共用
    'core/platform/run-tool.ts': { spawn: 3 }, // 平台适配层调系统命令的唯一出口（2026-12-23·系统代理 / 桌面目录 / 选文件夹 / 机器标识共用）：①异步 execFile ②同步 execFileSync；都不经外壳、都带超时（缺省 5 秒，选文件夹 180 秒），到点即杀、收完即回；③runDetached 的 spawn（detached+unref）：只在后端退出途中发「系统代理变了」的通知用，命令自己跑完就退出，不归后端释放
    'core/proxy.ts': { spawn: 2 }, // Windows 系统代理注册表读取（2026-11-22 去主线程阻塞）：①首次冷读 execFileSync('reg', …, 3s 超时收完即回，省去原 execSync 的 cmd.exe 壳）；②后续 15s 刷新改走异步 execFile('reg', …, 3s 超时收完即回，regRefreshing 单飞去重）
    'channels/routes.ts': { interval: 1 }, // SSE 实时流式端点（2026-08-28）：/:id/stream 的 setInterval(200ms)·连接关闭/5 分钟兜底/3 秒会话结束即 clearInterval
    'chatlog/executor.ts': { spawn: 1 },
    'core/engine-run.ts': { interval: 1, spawn: 6 }, // 语音/翻译运行族拆出 engine-voice（7 封装随迁）+ 取文本常驻 chat-serve 工作池（2026-08-24）；interval=取文本工位空闲回收巡检（2026-09-05 T114·60s 一拍·只杀空闲超 TTL 的·已 unref·TTL 设 0 则压根不起）
    'core/engine-voice.ts': { spawn: 1 }, // 只有常驻翻译进程在这里启动。语音、识别和单次翻译共用 engine-once.ts。
    'knowledge/vector-store.ts': { interval: 1 }, // 2026-10-18 架构审查 S2b：空闲收线巡检器（unref·每 1–5 分钟看一眼；没有线程/有在途请求一律不动；线程被收后下次检索自动再拉起；OWL_EMBED_IDLE_MIN=0 关闭）
    'core/task-store.ts': { interval: 1 }, // 任务状态没写进盘时每 10 秒再写一次：写失败才起，存进去就 clearInterval，已 unref
    'core/no-progress.ts': { interval: 1 }, // P1-2 引擎零输出看门狗（2026-10-18 审查）：spawn 后拉起、每分钟巡一次；close/error 两个收尾路径都 stop()（stop 里 clearInterval），并 unref 不拖住进程退出
    // 2026-10-21：第二个 interval＝每 10 分钟落一行健康快照（health-history.ndjson，超 2MB 轮转 .1）——
    //   unref，进程退出即自行结束；stopMemoryMonitor 只清巡检器，快照器由进程生命周期兜底（它只 append，停了也不会脏）。
    'core/memory-monitor.ts': { interval: 2 },
    'core/disk-monitor.ts': { interval: 1 }, // T133 磁盘低水位巡检（5 分钟一拍·已 unref·stopDiskMonitor 在优雅关停与致命崩退两条路径都清）
    // 2026-10-21：看护的看护（nanny）——后端起来时 detached 拉一个独立进程，盯 supervisor.lock 心跳；
    //   进程一生只在启动时拉一次（spawned 幂等），nanny 自己见到停止旗标就退出；测试里 NODE_TEST_CONTEXT 一律不拉。
    'core/nanny-spawn.ts': { spawn: 1 },
    // nanny 运行体：两个定时器——20 秒巡检 + 一个极慢的保活句柄（让事件循环别退出）；进程见到停止旗标/数据根消失即退出。
    'core/nanny-run.ts': { interval: 2, spawn: 1 }, // spawn＝拉起监督器（detached·unref；监督器自己再拉后端）
    'index.ts': { listen: 1 },
    'jobs/executor.ts': { interval: 1, spawn: 1 },
    'jobs/scheduler.ts': { interval: 2 },
    'kbcompile/executor.ts': { interval: 1, spawn: 1 },
    'kbtask/executor.ts': { spawn: 1 },
    'kbtask/routes.ts': { spawn: 1 },
    'materials/executor.ts': { interval: 1, spawn: 1 },
    'mcp/stdio-client.ts': { spawn: 1 },
    'media/local-multimodal.ts': { spawn: 1 },
    'media/media-preprocess.ts': { spawn: 1 },
    'media/tool-paths.ts': { spawn: 1 }, // 只在系统里装了不止一份 ffmpeg 时问一次「有哪些编码器 / 滤镜」：execFileSync 15 秒超时，收完即回，结果按文件缓存
    'media/task-scanner.ts': { interval: 1, spawn: 1 },
    'models/health.ts': { interval: 1 }, // 密钥健康巡检（T71·2026-09-03）：6 小时一轮真发 /models 探活，失效当日标红；定时器 unref 常驻无泄漏
    'net/vless.ts': { listen: 2 }, // VPN 回环代理桥（2026-09-01·扫码直连 VPN）：disconnectVpn 时 bridge.close() 释放；listen②=固定口被占回退随机口（2026-09-02）
    'net/vpn.ts': { interval: 2 }, // interval①=系统代理值守 ②=节点探活巡检（T42）；断开、后端有序退出（运行作用域「vpn」）时都 clearInterval。改系统代理的命令 2026-12-23 起经 core/platform/run-tool.ts
    'rpa/list-worker.ts': { spawn: 1 }, // 流程列表短时进程，身份变更、空闲 20 秒或关闭时收回，挂起的请求也有看门狗。
    'rpa/routes.ts': { interval: 1, spawn: 1 }, // interval＝流式执行每 25 秒发一行注释保活（2026-12-24）：响应结束或连接断开后的下一拍自己 clearInterval，已 unref
    'rpa/run-finalize.ts': { interval: 1 }, // T130 活性看门狗（每 tick 看一眼"上次有动静到现在"·已 unref；子进程 close/error/判死三条路都 stop() 清）
    'rpa/routes-recording.ts': { spawn: 1 }, // 录制族 record-loop 常驻子进程（2026-08-25 拆出即登记·拆分必登记）
    'runtime/process-guard.ts': { interval: 1, spawn: 1 }, // execOutput 唯一同步出口：netstat 3s / PowerShell CIM 真实身份查询 5s，收完即回、无滞留句柄；查询失败按各调用点口径接管或拒绝停止
    'runtime/posix-process.ts': { spawn: 1 }, // macOS / Linux 上唯一的同步查询出口（ps / lsof，带超时，收完即回、无滞留进程），进程身份、端口归属和杀树都从这里走
    'runtime/loop-watchdog.ts': { interval: 1 }, // T97 事件循环看门狗·主线程心跳（5s 一拍·已 unref·stopLoopWatchdog/关停链与致命崩退路径都会清）
    'runtime/loop-watchdog-worker.ts': { interval: 1 }, // T97 工作线程巡检（1s 一拍·刻意不 unref——unref 了这条线程会自己空转退出＝看门狗自杀；随 worker.terminate() 一起释放）
    'runtime/engine-pids.ts': { spawn: 1 }, // T94 引擎 pid 台账：唯一一处 execFile（核对/回收时跑 powershell/ps/taskkill·带 15s 超时·收完即回）
    'core/runtime-scope.ts': { interval: 1 }, // 作用域登记表自身的 setInterval 包装（7.1 落地）
    'server/proxy-protocol.ts': { listen: 1 }, // 云端 HTTPS 域名版专用（2026-09-16·只在 OWLAGENT_PROXY_PROTOCOL=1 时起）：外层 net 服务替 HTTP 服务监听原端口、读掉代理递来的真实来源再交接；释放＝server.close 被接管成「外层 close 等交接出去的连接全收完」，关停链照原样调 server.close 即释放；默认形态压根不起
    'server/bootstrap.ts': { interval: 7 }, // 2026-11-23：少一处（一条已下线的接入路径自带的那个周期任务随之撤掉·8→7）；程序内检查更新每日巡检（2026-09-22·24h 一次向发布页问最新版，有新版进系统提醒；scopedInterval 关停即释、已 unref；首查 3 分钟后一次 setTimeout 已 unref）；interval⑤=监督器心跳看护（T91·30s 查一次 supervisor.lock，失联 WARN 一次、恢复再报；scopedInterval 关停即释、已 unref）；interval⑥=每日自动备份轮询（T96·60s 判「到时且今日未跑」，打包在工作线程里跑；scopedInterval 关停即释、已 unref） interval⑦=开机自启提醒（2026-09-20·每 5 分钟看一眼「看护计划任务装没装」，没装且起够 10 分钟就往收件箱提醒一次；scopedInterval 关停即释、已 unref）
    'studio/preview-proxy.ts': { spawn: 1 },
  };
  const PATS: Array<[keyof NonNullable<(typeof REGISTRY)[string]>, RegExp]> = [
    ['interval', /\bsetInterval\s*\(|\.scopedInterval\s*\(/], // scopedInterval＝已登记进作用域的定时器（7.1 落地·同样计数）
    ['spawn', /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/],
    ['listen', /\.listen\s*\(/],
  ];
  const actual = new Map<string, Record<string, number>>();
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== 'dist') walk(p);
        continue;
      }
      if (!e.name.endsWith('.ts')) continue;
      const relPath = path.relative(srcRoot, p).split(path.sep).join('/');
      const lines = fs.readFileSync(p, 'utf8').split('\n');
      for (const [kind, re] of PATS) {
        const n = lines.filter((l) => {
          const s = l.trim();
          return !s.startsWith('//') && !s.startsWith('*') && re.test(l);
        }).length;
        if (n) {
          const rec = actual.get(relPath) || {};
          rec[kind] = n;
          actual.set(relPath, rec);
        }
      }
    }
  };
  walk(srcRoot);
  const problems: string[] = [];
  for (const [file, kinds] of actual) {
    const reg = REGISTRY[file];
    for (const [kind, n] of Object.entries(kinds)) {
      const expected = (reg as Record<string, number> | undefined)?.[kind] ?? 0;
      if (n !== expected) {
        problems.push(`${file} 的 ${kind} 实测 ${n} 处 ≠ 登记 ${expected} 处——有增删资源点请**有意识地**更新本清单（并写清它何时释放）`);
      }
    }
  }
  for (const file of Object.keys(REGISTRY)) {
    if (!actual.has(file)) problems.push(`${file} 登记在册却一个资源点都没扫到（清单可能已烂尾——请核对后更新）`);
  }
  assert.deepEqual(problems, [], '运行资源清单与实测不符：\n' + problems.join('\n'));
});

// ★依赖对账·npm 侧（2026-08-30）：iconv-lite 幽灵依赖（用了没声明·靠传递依赖跑着）靠人工对账偶然发现后收口。
//   门禁跑 scripts/check-npm-deps.mjs（锚定仓库根·杜绝 cwd 读错包）：幽灵依赖/未用生产依赖任一存在即非 0 退出 → 当场红。
//   execFileSync 直跑 node（非 shell·不碰「src 无 shell 子进程」红线——此为测试文件）。
test('依赖对账·npm 侧：幽灵依赖/未用生产依赖当场红（backend+frontend）', () => {
  const script = fileURLToPath(new URL('../../../scripts/check-npm-deps.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [script], { encoding: 'utf8' }); // 非 0 会抛 → 测试红
  assert.ok(out.includes('[apps/backend]') && out.includes('[apps/frontend]'), '两侧对账结果都要在输出里');
});

// —— 批量下载图片打包 utils/zipstore：手写「仅存储」ZIP 每字节都要对，否则 Windows 报「压缩包损坏」（补真跑校验）——
//   用户要「批量下载对话里的图、不用一张张点」：多张打成一个整齐 zip 一次下完（免浏览器「允许下载多个文件」弹窗 + 散图满下载夹）。
//   ZIP 是手写的二进制容器，CRC-32 或任一字节偏移错一位，资源管理器就报「压缩包损坏」→ 用户白下一个打不开的文件。故真 import 真跑：
//   钉死 CRC-32 标准测试向量、本地头/EOCD 签名、中央目录对齐，并「自解压」逐条目比对——证明打出的 zip 内部自洽、可被正确解开、中文名不乱码。
test('批量下载打包 zipstore：仅存储 ZIP 每字节正确·CRC 标准向量·自解压逐条字节一致·中文名 UTF-8（补真跑校验）', async () => {
  const { zipStoreBytes, crc32 } = await import('../../frontend/src/utils/zipstore.js');

  // ① CRC-32 标准测试向量："123456789" → 0xCBF43926（错一位就红灯，钉死校验和实现）
  assert.equal(crc32(new TextEncoder().encode('123456789')) >>> 0, 0xcbf43926, 'CRC-32 标准向量 123456789 → 0xCBF43926');

  // ② 造几条目：含中文名、二进制、1 字节边界、较大文件
  const mk = (n: number) => {
    const a = new Uint8Array(n);
    for (let i = 0; i < n; i++) a[i] = (i * 37 + 11) & 0xff;
    return a;
  };
  const entries = [
    { name: 'OwlAgent-图片-01.png', data: mk(1234) },
    { name: 'OwlAgent-图片-测试中文名-02.webp', data: mk(1) },
    { name: 'OwlAgent-图片-03.gif', data: mk(70000) },
  ];
  const zip = zipStoreBytes(entries);
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);

  // ③ 头尾签名 + 条目数 + 中央目录对齐（无空洞/无越界）
  assert.equal(dv.getUint32(0, true), 0x04034b50, '开头是本地文件头签名 PK\\x03\\x04');
  const eocdOff = zip.length - 22; // 无整包注释故 EOCD 恰在末 22 字节
  assert.equal(dv.getUint32(eocdOff, true), 0x06054b50, '结尾是 EOCD 签名 PK\\x05\\x06');
  assert.equal(dv.getUint16(eocdOff + 10, true), entries.length, 'EOCD 记录的条目总数 = 输入条目数');
  const centralOff = dv.getUint32(eocdOff + 16, true);
  const centralSize = dv.getUint32(eocdOff + 12, true);
  assert.equal(centralOff + centralSize, eocdOff, '中央目录偏移 + 大小 恰好接到 EOCD');

  // ④ 「自解压」：走中央目录 → 每条按本地头定位取回存储字节 → 逐字节 + CRC + 名字比对
  const dec = new TextDecoder('utf-8');
  let p = centralOff;
  for (let k = 0; k < entries.length; k++) {
    assert.equal(dv.getUint32(p, true), 0x02014b50, `第 ${k + 1} 条中央目录头签名`);
    const flags = dv.getUint16(p + 8, true);
    assert.equal(flags & 0x0800, 0x0800, `第 ${k + 1} 条置了 UTF-8 文件名标志位（中文不乱码）`);
    const crcRec = dv.getUint32(p + 16, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = dec.decode(zip.slice(p + 46, p + 46 + nameLen));
    // 定位本地头，跳过其定长 30 + 文件名 + 额外字段 → 数据区
    assert.equal(dv.getUint32(localOff, true), 0x04034b50, `第 ${k + 1} 条本地头签名`);
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const got = zip.slice(dataStart, dataStart + compSize);
    const want = entries[k].data;
    assert.equal(name, entries[k].name, `第 ${k + 1} 条文件名正确（含中文）`);
    assert.equal(got.length, want.length, `第 ${k + 1} 条字节数一致`);
    assert.ok(Buffer.compare(Buffer.from(got), Buffer.from(want)) === 0, `第 ${k + 1} 条逐字节一致`);
    assert.equal(crc32(got) >>> 0, crcRec, `第 ${k + 1} 条 CRC 与中央目录记录一致`);
    assert.equal(crc32(want) >>> 0, crcRec, `第 ${k + 1} 条 CRC 与原文件一致`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(p, eocdOff, '走完所有中央目录头恰好抵达 EOCD（条目数/长度全对齐）');

  // ⑤ 空列表也不炸：只有一条 EOCD（22 字节）
  const emptyZip = zipStoreBytes([]);
  assert.equal(emptyZip.length, 22, '空列表 = 仅 22 字节 EOCD');
  assert.equal(
    new DataView(emptyZip.buffer, emptyZip.byteOffset, 22).getUint32(0, true),
    0x06054b50,
    '空 zip 就是一条 EOCD',
  );
});

// —— 启动器自愈：崩了自动重启 + 抬堆上限 + 崩溃原因落盘 + 停止旗标协调（#473·用户"云端尤其致命，用户无法登录服务器重启"）——
//   内存看护只把崩溃"变得有迹可循"；真正让崩溃"自愈"（无人值守自动重启）、"可复现原因"（把致命内存耗尽写进
//   诊断报告）由外层启动器守护完成。本门禁盯住仓库里日常自用的三个启动件（打包版启动器由桌面打包脚本生成、
//   不在仓库内，靠打包时的干净环境验证把关）：
//   ① run-backend-hidden.vbs：2026-08-19 起升级「健康看护」——非阻塞拉起后端（sh.Run 第三参 False）+
//      每 5 秒双探（进程活着吗 ProcessAlive + 端口答不答 HealthOk /api/health）；进程活着但端口死 ~30 秒＝僵尸
//      （真机事故：进程活、心跳照打、监听没了，旧版只等退出永远发现不了）→ taskkill /T /F 杀树重拉；
//      全程写 supervisor.log 留痕；见停止旗标先亲手清子进程再退；Do…Loop 自愈/堆上限/崩溃报告/1 秒切片不变；
//   ② 双击看首屏.cmd（T95 起＝启动器唯一模板，打包版「启动 OwlAgent.cmd」与它字节一致）：判定树
//      「/api/health 有 alive:true → 只开首屏 | backend-guard.json / supervisor.lock 的 pid 还活着 → 只开首屏
//      | 都没有才冷启动」；**一处按端口杀都不许有**——端口被外人占只写 launcher.log 并如实提示，要停请走 _stop.ps1；
//   ③ 停止.cmd：先落停止旗标（守护见旗标就收手，不再自动重起）再杀进程。
test('启动器自愈：重启循环 + 堆上限 + 崩溃报告 + 停止旗标协调（仓库 vbs/cmd）（#473）', async () => {
  const { fileURLToPath } = await import('node:url');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const rd = (name: string) => fs.readFileSync(path.join(repoRoot, name), 'latin1'); // latin1：GBK 中文不乱，只比 ASCII 子串

  // ① 兜底守护脚本 run-backend-hidden.vbs（T95：仅「这台机器没有 node 运行环境」时才用；主路径＝scripts/supervisor.mjs）
  const vbs = rd('run-backend-hidden.vbs');
  //   头部这段中文要按 UTF-8 读（rd() 用 latin1 只比 ASCII 子串，中文字面量对不上）
  const vbsU8 = fs.readFileSync(path.join(repoRoot, 'run-backend-hidden.vbs'), 'utf8');
  assert.ok(/FALLBACK ONLY/.test(vbs) && /supervisor\.mjs/.test(vbs) && vbsU8.includes('兜底'),
    'vbs 头部必须写明「仅在没有 node 运行环境时兜底；主路径＝scripts/supervisor.mjs」——防日后有人又把它当主路径');
  assert.ok(/\bDo\b[\s\S]*\bLoop\b/.test(vbs), 'vbs 必须是"崩了自动重启"的循环（Do…Loop）——无人值守也能恢复');
  assert.ok(
    /sh\.Run\(cmd, 0, False\)/.test(vbs),
    'vbs 必须非阻塞拉起后端（sh.Run 第三参 False）——看护循环接管：阻塞等待版发现不了「进程活着但监听没了」的僵尸（2026-08-19 真机事故）',
  );
  assert.ok(/Function ProcessAlive/.test(vbs) && /Function HealthOk/.test(vbs),
    'vbs 必须双探：进程活性（ProcessAlive）+ 端口健康（HealthOk）——光看进程死活不够');
  assert.ok(vbs.includes('/api/health'), '健康探针必须打 /api/health（有监听才算活）');
  assert.ok(/taskkill \/T \/F/.test(vbs), '僵尸（进程活而端口死 ~30 秒）必须杀树重拉——绝不留一个谁也发现不了的死服务');
  assert.ok(vbs.includes('supervisor.log'), '看护全程写 supervisor.log——静默死亡也要有尸检证据');
  assert.ok(/stop flag: killing child/.test(vbs), '见停止旗标退出前必须亲手清掉自己拉起的子进程（不指望别人代劳）');
  assert.ok(
    vbs.includes('--max-old-space-size=') && /heapMB\s*=\s*4096/.test(vbs),
    'vbs 必须抬高 V8 堆上限到 4096MB（长任务有余量，晚一点 OOM）',
  );
  assert.ok(
    vbs.includes('--report-on-fatalerror') && vbs.includes('--report-directory'),
    'vbs 必须让致命错误（含内存耗尽）写一份诊断报告到日志目录——从此崩溃有原因可查',
  );
  assert.ok(/stopFlag/.test(vbs) && vbs.includes('backend.stop'), 'vbs 必须认停止旗标 backend.stop（干净停机不被自动重启对抗）');
  assert.ok(/WScript\.Sleep 1000/.test(vbs), 'vbs 退避等待要按 1 秒切片（停止请求约 1 秒内被响应，不被长睡拖住）');
  // 2026-08-24 真机坑：后端连跑 >9.1 小时（32767 秒）后正常结束/重拉时，CInt(ran) 溢出（CInt 上限 32767）→
  //   守护脚本自己崩掉弹 Windows Script Host 错误框、后端再也拉不起来。钉死：长秒数一律 CLng（约 68 年上限），全脚本禁 CInt。
  assert.ok(!/\bCInt\s*\(/.test(vbs), '守护脚本绝不用 CInt（>9.1 小时必溢出·2026-08-24 真机事故）——长秒数用 CLng');
  assert.ok(/CLng\(ran\)/.test(vbs), '运行时长日志必须用 CLng(ran)（长任务/长运行不溢出）');

  // ② 双击看首屏.cmd（T95：启动器唯一模板·判定树不误杀·端口不盲杀）
  const startCmd = rd('双击看首屏.cmd');
  const startCmdBuf = fs.readFileSync(path.join(repoRoot, '双击看首屏.cmd'));
  // — 编码红线：纯 ASCII + CRLF + 无 BOM（打包时原样拷贝，两版必须字节一致）
  assert.ok(!(startCmdBuf[0] === 0xef && startCmdBuf[1] === 0xbb && startCmdBuf[2] === 0xbf), '启动器不许带 BOM');
  assert.ok(startCmdBuf.every((b) => b < 0x80), '启动器必须纯 ASCII（中文引导交给 starting.html，别在 cmd 里混编码）');
  assert.ok(!/(^|[^\r])\n/.test(startCmd), '启动器必须按 CRLF 写盘（不许出现裸 LF）');
  assert.ok(!/\bgoto\b/i.test(startCmd), '启动器禁用跳转标签（切码页+BOM+跳转混用是历史上的静默闪退真凶）');
  // — 判定树三态齐全
  assert.ok(startCmd.includes('/api/health'), '判定树第一步必须探 /api/health（活着就只开首屏，绝不重启）');
  assert.ok(/alive/.test(startCmd) && !/"ready":true/.test(startCmd),
    '健康判据用 alive（任意 200 即可，绝不要求 ready:true——正在就绪的后端不许被当成死的重启）');
  assert.ok(startCmd.includes('backend-guard.json') && startCmd.includes('supervisor.lock'),
    '判定树第二步必须读 backend-guard.json / supervisor.lock（正在启动就只开首屏，绝不杀）');
  assert.ok(/LAUNCH-JUDGE=/.test(startCmd) && /--dry-run/.test(startCmd), '必须有 --dry-run 判定自检开关（单测据此三态断言）');
  // — 绝不按端口杀：这是本卡的核心红线
  assert.ok(!/taskkill/i.test(startCmd), '启动器一处杀进程都不许有（要停请走 _stop.ps1 的守卫核验式停止）');
  assert.ok(!/Stop-Process/i.test(startCmd), '启动器不许按端口强杀进程');
  assert.ok(/LAUNCH-PORT-BUSY-FOREIGN/.test(startCmd), '端口被外人占必须只写日志+如实提示，不杀未知进程');
  // — 铁律 0 的补偿：老启动器冷启动时顺手强杀本地语音服务（TTS 38086 / ASR 38081）好让重启加载新版本。
  //   那是「杀证明不了是自己人的进程」，T95 拿掉了；拿掉就必须给替代路径——如实记一笔 + 告诉用户怎么自己刷新。
  assert.ok(/38086/.test(startCmd) && /38081/.test(startCmd) && /LAUNCH-VOICE-SERVICE-STILL-UP/.test(startCmd),
    '本地语音服务残留必须如实记一笔（不杀，但也不许一声不吭——否则就是把能做到的事换成了做不到）');
  // — 冷路径仍要清停止旗标（否则新监督器一看见旗标就自己退了）+ 交给 Node 监督器
  assert.ok(/del \/f \/q[^\n]*backend\.stop/.test(startCmd), '冷路径必须清掉停止旗标');
  assert.ok(!/type nul >[^\n]*backend\.stop/.test(startCmd), 'T95 起不再「先落旗标再杀旧」——旗标只该由停止脚本来落');
  assert.ok(/supervisor\.mjs/.test(startCmd), '冷路径必须拉起 Node 监督器 scripts\\supervisor.mjs（自分离，不卡住本窗口）');
  assert.ok(/OWLAGENT_LAUNCHER=script/.test(startCmd), '冷路径必须标注拉起来源（supervisor.log 一眼看出是谁拉的）');
  // — 单一模板：_start.ps1 只做薄壳，逻辑不许再写第二份
  const startPs1Buf = fs.readFileSync(path.join(repoRoot, '_start.ps1'));
  const startPs1 = startPs1Buf.toString('utf8').replace(/^﻿/, '');
  assert.ok(startPs1Buf[0] === 0xef && startPs1Buf[1] === 0xbb && startPs1Buf[2] === 0xbf, '_start.ps1 必须 UTF-8 带 BOM');
  assert.ok(startPs1.includes('双击看首屏.cmd'), '_start.ps1 必须调同一份启动器（单一模板）');
  assert.ok(!/Stop-Process/i.test(startPs1), '_start.ps1 不许按端口杀（T95 红线）');
  assert.ok(!/Get-NetTCPConnection/.test(startPs1), '_start.ps1 不许再自带端口探测/杀进程逻辑');
  assert.ok(!/Invoke-WebRequest/.test(startPs1), '_start.ps1 不许再自带第二套健康探测（判定树只有一处真源）');
  assert.ok(/param\(\[switch\]\$DryRun\)/.test(startPs1) && startPs1.includes('--dry-run'), '_start.ps1 必须把 -DryRun 原样透传');

  // ③ 停止.cmd：先落旗标再杀
  const stopCmd = rd('停止.cmd');
  // RWR-O04 起 停止.cmd=纯 ASCII 壳、逻辑在 _stop.ps1：旗标必须先于任何杀进程；按守卫档案核验停止。
  assert.ok(/_stop\.ps1/.test(stopCmd), '停止.cmd 只做拉起 _stop.ps1（ASCII 壳·编码红线）');
  const stopPs1 = rd('_stop.ps1');
  assert.ok(stopPs1.indexOf('backend.stop') >= 0 && stopPs1.indexOf('backend.stop') < stopPs1.indexOf('Stop-Process'), '停止脚本必须先落停止旗标再杀（守护见旗标才不会自动重起）');
  assert.ok(stopPs1.indexOf('backend-guard.json') >= 0, '停止按守卫档案核验（PID 所有权·绝不按端口杀未知进程）');
  // T94：先请后端自己优雅关停（冲刷会话→排空→收连接），超时才强杀；再回收 Stop-Process 收不到的引擎子进程。
  assert.ok(
    stopPs1.indexOf('system/shutdown') >= 0 && stopPs1.indexOf('system/shutdown') < stopPs1.indexOf('Stop-Process'),
    '停止脚本必须先请后端优雅关停、超时才 Stop-Process 强杀（绝不上来就砍掉正在生成的东西）',
  );
  assert.ok(stopPs1.indexOf('engine-pids.json') >= 0, '停止脚本必须回收引擎子进程（Stop-Process 不连坐子孙进程）');
});

// —— 知识库大资料量两道闸（用户 2026-08-04「成千上万个 markdown 塞给大模型会失败」）——
test('小文件打包提炼 + 打包失败显式失败（绝不静默漏掉坏文件）', () => {
  const kb = fs.readFileSync(new URL('../../../engine/chatlog_organizer/knowledge_base.py', import.meta.url), 'utf8');
  assert.ok(/def _bundle_materials/.test(kb), '必须有小文件打包');
  assert.ok(/ReductionCoverageError/.test(kb) && /未覆盖全部输入/.test(kb), '打包/分块失败必须显式失败，绝不静默漏料');
  assert.ok(/_distill_units_bounded/.test(kb), '批量提炼必须走有界 in-flight 调度');
});

test('P2批：README 更新记录对账（BUG-13）——日期节唯一且按日升序、安装包版本对照在位', () => {
  const md = fs.readFileSync(new URL('../../../README.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(md.includes('安装包版本对照'), '更新记录必须有安装包版本对照说明（pkg-年.月.日 ↔ 记录节）');
  const dates = [...md.matchAll(/^### (20\d{2}-\d{2}-\d{2}) ·/gm)].map((m) => m[1]);
  assert.ok(dates.includes('2026-12-31'), '保留首次公开发布的日期供核对');
  const dup = dates.filter((d, i) => dates.indexOf(d) !== i);
  assert.deepStrictEqual([...new Set(dup)], [], `更新记录日期节不许重复（近重复节必须合并）：${[...new Set(dup)].join(',')}`);
  const sorted = [...dates].sort();
  assert.deepStrictEqual(dates, sorted, '更新记录日期节必须按日升序（不许日期错位）');
  // 关于页版本行（版本号+构建时间+commit）必须与 /api/version 同源——源码闸：SettingsPanel 从 /api/version 取 buildAt/commit。
  const sp = fs.readFileSync(new URL('../../frontend/src/components/SettingsPanel.vue', import.meta.url), 'utf8');
  assert.ok(sp.includes('/api/version') && sp.includes('commit'), '关于页必须展示 /api/version 的构建时间与 commit（对账可追溯）');
});

test('P2批：前端 chunk 性能预算显式落地（BUG-14）', () => {
  const vite = fs.readFileSync(new URL('../../frontend/vite.config.ts', import.meta.url), 'utf8');
  assert.ok(/chunkSizeWarningLimit:\s*560/.test(vite), '必须显式设性能预算（560KB·只许降不许涨）');
  // dist 存在时（本机已构建）硬校验最大块不破顶
  const distDir = new URL('../../frontend/dist/assets', import.meta.url);
  if (fs.existsSync(distDir)) {
    const big = fs.readdirSync(distDir).filter((f) => f.endsWith('.js'))
      .map((f) => fs.statSync(new URL(`../../frontend/dist/assets/${f}`, import.meta.url)).size)
      .sort((a, b) => b - a)[0] || 0;
    assert.ok(big <= 600 * 1024, `最大 chunk ${Math.round(big / 1024)}KB 超 600KB 硬顶`);
    // 2026-10-19（审查 P3-2）：推荐技能目录已改为按需 JSON（public/skill-catalog.json），SkillsPanel chunk 从 499KB 降到 66KB。
    //   这条棘轮钉住它：谁再把目录数据编回组件，chunk 立刻撞 200KB 上限。
    const skillsChunks = fs.readdirSync(distDir).filter((f) => /^SkillsPanel-.*\.js$/.test(f));
    for (const f of skillsChunks) {
      const kb = Math.round(fs.statSync(new URL('../../frontend/dist/assets/' + f, import.meta.url)).size / 1024);
      assert.ok(kb <= 200, 'SkillsPanel chunk ' + kb + 'KB 超 200KB（目录必须走 skill-catalog.json 按需拉，别再编回组件）');
    }
    assert.ok(fs.existsSync(new URL('../../frontend/public/skill-catalog.json', import.meta.url)), '推荐技能目录必须以 public/skill-catalog.json 形式存在（面板按需 fetch）');
  }
});

// —— 后端失联横幅（2026-08-21·真机两次「后端无声消失」）：界面绝不装没事——轻探健康、两连失败亮横幅、探通收起+报恢复 ——
test('源码门禁·后端失联守望：15s 轻探+两连败亮横幅+指路启动器+恢复收起+卸载清计时器+后台标签页不探', async () => {
  // T52：守望本体下沉 utils/chatDeliveries.ts（计时器经 Ref 桥接）、横幅/接线留在 ChatHome.vue——合并看。
  const chatSrc = readChatHomeSrc();
  assert.ok(/backendWatchTimerRef\.set\(window\.setInterval\(\(\) => void backendWatchTick\(\), 15000\)\)/.test(chatSrc), 'onMounted 必须挂 15s 失联守望');
  // T91：分支体扩成花括号块（顺手把 supervisorMissing 归零，避免两条横幅叠加）——门禁口径照旧盯「两连败才亮」
  assert.ok(/backendMisses >= 2\)\s*\{?\s*backendDown\.value = true/.test(chatSrc), '必须连续两次失败才亮横幅（单次抖动不惊扰）');
  assert.ok(/document\.hidden\) return/.test(chatSrc), '后台标签页必须不探（省电省请求）');
  const { backendDownText } = await import('../../frontend/src/utils/backendStatus.js');
  assert.match(backendDownText({ os: 'win32', local: true, admin: true }), /双击安装目录里的「启动 OwlAgent\.cmd」重新拉起/, '横幅必须指路启动器');
  assert.ok(chatSrc.includes('{{ backendDownNote }}'), '横幅要用按身份和系统写好的文案');
  assert.ok(/clearInterval\(backendWatchTimerRef\.get\(\)\)/.test(chatSrc), '卸载必须清计时器');
  assert.ok(/data-testid="backend-down-banner"/.test(chatSrc), '失联横幅必须有 testid');
});

// —— T151 · 验证纪律的三句关键句与 验证矩阵入库状态（门禁自己盯着自己，别写完就烂）——
test('T151：README「验证」段的门禁清单 / CI 在线日期 / 三段式口径三句关键句在位', () => {
  const md = fs.readFileSync(new URL('../../../README.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(md.includes('#### 验证（改完代码怎么自证）'), '「开发者自己跑」下必须有验证小节');
  assert.ok(md.includes('**门禁清单**'), '关键句 1：必须如实列门禁清单');
  assert.ok(/source-gates\.mjs/.test(md), '门禁清单必须点名 scripts/source-gates.mjs');
  assert.ok(md.includes('**CI 在线日期**'), '关键句 2：必须写 CI 在线日期（未上线就如实写未上线）');
  assert.ok(md.includes('后端 N/N · 引擎 M/M · 前端 K/K'), '关键句 3：必须写提交说明三段式口径');
  for (const k of ['品牌词', 'MarkdownIt', 'realtime-registry.ts', 'zh-TW', 'prefers-reduced-motion']) {
    assert.ok(md.includes(k), `门禁清单缺项：${k}`);
  }
});

// T151（2026-09-10）改口径：原先这条只要求「忽略与入库二者必居其一」，于是「被忽略着」也算合格——
//   而那正是病本身（工作流从没进过库，所有检查只在一台开发机上跑，且因为被忽略连 git status 都不吭声）。
//   现在按 T151 的终局判：**任何忽略规则都不许再挡住它**，入库这条腿则允许一个明摆着的过渡态
//   （已解除忽略、但还没 commit）——过渡态的判据是 git status 里看得见它，看不见就判红。
test('T151：docs/verify.example.yml 必须「git 看得见」——.gitignore 无忽略行、check-ignore 不命中、已入库或在 status 里待提交', () => {
  const repoRoot = new URL('../../../', import.meta.url);
  const rel = 'docs/verify.example.yml';
  const cwd = fileURLToPath(repoRoot);
  const ymlPath = fileURLToPath(new URL(rel, repoRoot));
  assert.ok(fs.existsSync(ymlPath), '验证矩阵文件必须在磁盘上（不许丢）');

  // ① 字面这条老忽略行必须绝迹——它是本卡的病根，写回来当场红。
  const gi = fs.readFileSync(fileURLToPath(new URL('.gitignore', repoRoot)), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!gi.split('\n').some((l) => l.trim() === '.github/workflows/'),
    '.gitignore 不许再有 `.github/workflows/` 忽略行（加回来＝远端检查静默消失）');

  // 下面三条腿都要问 git；本机没 git（打包验证目录/源码导出副本）就如实跳过，不假装通过。
  // 每一句都把 `-c core.quotepath=false` 写在参数数组里（不抽成 helper）：这一处问的是纯 ASCII 路径、
  //   转义与否都一样，但口径统一比「这处恰好不受影响」值钱——P15 的闸按「凡自己拼 ls-files 的那对方括号里
  //   得看得见这个开关」判，抽进 helper 就看不见了，留一处例外，下一个照着抄的人就抄走了那处例外。
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  let tracked: boolean;
  let visible: boolean;
  try {
    tracked = run(['-c', 'core.quotepath=false', 'ls-files', '--', rel]).trim().length > 0;
    // ② 不只看 .gitignore 的字面：`.github/`、`*.yml`、.git/info/exclude 里另写一条……
    //    都能把它重新挡回去。check-ignore 是「到底忽略没忽略」的唯一确切答案（命中才 exit 0）。
    let hit = '';
    try {
      hit = run(['-c', 'core.quotepath=false', 'check-ignore', '-v', '--', rel]).trim();
    } catch {
      hit = ''; // 非零退出＝没被任何规则命中，正是我们要的
    }
    assert.equal(hit, '', `不许有任何忽略规则挡住 验证矩阵，命中的是：${hit}`);
    // ③ 待提交的过渡态判据：-uall 让 git 逐份列未跟踪文件（默认只报到目录名 `.github/`，问不出文件级）。
    visible = run(['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall', '--', rel]).trim().length > 0;
  } catch {
    console.log('[regression-packaging] 本机 git 不可用，跳过入库状态核对（如实跳过，不假装通过）');
    return;
  }
  assert.ok(tracked || visible,
    '验证矩阵既没入库、git status 里也看不见它——那就等于被静默漏掉了（本卡要根治的正是这个）');
  if (!tracked) {
    console.log('[regression-packaging] T151 过渡态：忽略已解除，工作流待随本次改动一并提交（如实报告，不假装已入库）');
  }
});

// —— T91 启动链源码闸：新增/改动的启动脚本必须「.ps1 带 BOM、不写死盘符/主机名」，
//    监督器必须仍带心跳与拉起来源、且**幂等单例三件套一个都不许少**（防日后重构顺手削掉，铁律 0 回归闸）。
test('T91 启动链：register-autostart.ps1 带 BOM 且无写死盘符/主机；supervisor.mjs 含 heartbeatAt/OWLAGENT_LAUNCHER 且单例三件套仍在；startup-check 与 verify 已挂接', () => {
  const repo = new URL('../../../', import.meta.url);
  const ps1Path = fileURLToPath(new URL('scripts/register-autostart.ps1', repo));
  assert.ok(fs.existsSync(ps1Path), '看护计划任务注册脚本必须在：scripts/register-autostart.ps1');

  // ① .ps1 必须 UTF-8 带 BOM（中文 Windows 下没 BOM 就会按 ANSI 解读、中文提示全乱码）
  const buf = fs.readFileSync(ps1Path);
  assert.ok(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, 'register-autostart.ps1 必须是 UTF-8 带 BOM（首三字节 EF BB BF）');
  const ps1 = buf.toString('utf8').replace(/^\uFEFF/, '');

  // ② 零写死盘符 / 主机名 / 用户名——路径全部由 $PSScriptRoot 推导（换台机器、换安装目录都得能跑）
  //    盘符判据用「前面不是字母」挡掉 http:// 这类 URL 协议头，只抓 C:\ / D:/ 这种真盘符。
  const drive = ps1.match(/(?<![A-Za-z])[A-Za-z]:[\\/]/g);
  assert.strictEqual(drive, null, `register-autostart.ps1 不得写死盘符（实测 ${JSON.stringify(drive)}）——路径一律由 $PSScriptRoot 推导`);
  assert.ok(!/localhost:\d|127\.0\.0\.1/.test(ps1), 'register-autostart.ps1 不得写死主机/端口（要探健康交给 scripts/startup-check.mjs）');
  for (const k of ['$PSScriptRoot', 'OwlAgentWatchdog', '--launcher task', '-Remove', '-Cloud']) {
    assert.ok(ps1.includes(k), `register-autostart.ps1 缺关键项：${k}`);
  }

  // ③ 监督器：心跳 + 拉起来源（验收要 supervisor.log 里逐字出现「由计划任务拉起」）
  const sup = fs.readFileSync(fileURLToPath(new URL('scripts/supervisor.mjs', repo)), 'utf8');
  for (const k of ['heartbeatAt', 'OWLAGENT_LAUNCHER', '由计划任务拉起']) {
    assert.ok(sup.includes(k), `supervisor.mjs 缺关键项：${k}`);
  }
  // ④ 幂等单例三件套（原子锁 'wx' / PID 存活校验 / 自我隐藏分离）一个都不许少——这是「无幽灵、不重复起」的根
  for (const k of ["'wx'", 'pidAlive', 'OWLAGENT_SUP_DETACHED']) {
    assert.ok(sup.includes(k), `supervisor.mjs 的幂等单例三件套缺了 ${k}——绝不许在重构里顺手削掉（铁律 0）`);
  }

  // ④' T11 · 崩溃取证层挂接：小转储注册在主循环开跑之前、失败不阻断启动、可整条关掉
  assert.ok(fs.existsSync(fileURLToPath(new URL('scripts/supervisor-forensics.mjs', repo))), '取证层必须在：scripts/supervisor-forensics.mjs');
  for (const k of ['supervisor-forensics.mjs', "'diagnostics', 'dumps'", 'OWLAGENT_WER_DUMPS', 'registerLocalDumps(']) {
    assert.ok(sup.includes(k), `supervisor.mjs 缺 T11 取证挂接：${k}`);
  }
  const iReg = sup.indexOf('registerLocalDumps(');
  const iLoop = sup.indexOf('(async function loop()');
  assert.ok(iReg > 0 && iLoop > 0 && iReg < iLoop, '小转储必须在主循环开跑前注册——晚了这一轮的原生层崩溃就抓不到转储');
  // 注册失败只记一行、绝不阻断：既要有「未能注册」这句人话，也不许在注册之后立刻退进程
  assert.ok(sup.includes('未能注册小转储'), '注册失败必须如实记一行（其余取证照常），绝不静默');
  assert.ok(!/registerLocalDumps\([^)]*\)\s*;?\s*\n\s*process\.exit/.test(sup), '注册小转储失败绝不许阻断启动（铁律 0：取证不许拖慢自愈）');

  // ④'' X-02 · 瞬崩二连停拉挂接（2026-09-13）：判据在 supervisor-policy.mjs（纯函数，单测在 supervisor-policy.test.ts），
  //     这里钉主循环的接线——计数要记、要传、停拉那段人话要在 现场.md 里。
  const pol = fs.readFileSync(fileURLToPath(new URL('scripts/supervisor-policy.mjs', repo)), 'utf8');
  assert.ok(/prevImmediateCrash/.test(pol), '判据必须收「此前连续瞬崩次数」入参');
  assert.ok(/isNativeCrash\(code, signal\) && ran < 5 && prevImmediateCrash >= 1/.test(pol.replace(/\s+/g, ' ')), '停拉判据＝同签名连死且每次存活不足 5 秒');
  assert.ok(/immediateCrashStreak/.test(sup), '主循环必须记瞬崩连续计数');
  assert.ok(/prevImmediateCrash: immediateCrashStreak/.test(sup.replace(/\s+/g, ' ')), '主循环必须把计数传给判据');
  assert.ok(sup.includes('fail-fast 二连瞬崩'), '停拉的人话原因必须写进 现场.md（用户照着能手动启动）');

  // ⑤' T95 · 启动器单一模板：仓库启动器不写死盘符/用户目录（打包时原样拷贝，换任何安装目录都得能跑）。
  //     ★ 铁律 0：这里**只禁写死盘符/用户目录**，绝不套用上面那条「不得写死主机/端口」——
  //       启动器的本职就是探 127.0.0.1:<端口>，套上去唯一的「修法」就是删掉热复用探测＝弱化能力。
  const launcher = fs.readFileSync(fileURLToPath(new URL('双击看首屏.cmd', repo)), 'latin1');
  const lDrive = launcher.match(/(?<![A-Za-z])[A-Za-z]:[\\/]/g);
  assert.strictEqual(lDrive, null, `双击看首屏.cmd 不得写死盘符（实测 ${JSON.stringify(lDrive)}）——路径一律 %~dp0 推导`);
  assert.ok(!/C:\\Users\\|\/home\//i.test(launcher), '双击看首屏.cmd 不得写死用户目录');
  assert.ok(launcher.includes('%~dp0'), '路径必须由 %~dp0 推导（换安装目录照跑）');
  assert.ok(launcher.includes('app\\scripts\\supervisor.mjs') && launcher.includes('runtime\\node\\node.exe'),
    '单一模板必须自适应打包布局（app\\scripts + runtime\\node），否则打包版原样拷过去就废');

  // ⑤ 启动链断言脚本 + verify required 挂接（挂在覆盖率门禁之后）
  const chk = fs.readFileSync(fileURLToPath(new URL('scripts/startup-check.mjs', repo)), 'utf8');
  for (const k of ['OwlAgentWatchdog', 'supervisor.lock', '/api/health', 'SKIP']) {
    assert.ok(chk.includes(k), `startup-check.mjs 缺关键项：${k}`);
  }
  const verify = fs.readFileSync(fileURLToPath(new URL('scripts/verify.mjs', repo)), 'utf8');
  const iCov = verify.indexOf('覆盖率门禁');
  const iChk = verify.indexOf('启动链断言');
  assert.ok(iChk > 0, 'verify.mjs 的 required 档必须挂「启动链断言」');
  assert.ok(iChk > iCov, '「启动链断言」必须排在覆盖率门禁之后（required 末尾）');
});

// ═══ T152 · 门禁真实化的源码闸（2026-09-05）：并行门禁一支不漏、必跑项挂到位、证据图不脏工作树 ═══
//   这几条是「防回潮」的钉子：谁把收编进来的真验又排除掉、把必跑项摘掉、把截图写回工作树，这里立刻红。

test('T152 并行门禁：EXCLUDE 是带 reason 的对象表且 ≤2 条；浏览器工具族 8 支已收编进 SERIAL', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../test/e2e-parallel.mjs', import.meta.url)), 'utf8');

  // ① EXCLUDE 块：对象表，条目 ≤2，且每条必须写 reason（排除是减法，没理由不准加）
  const exIdx = src.indexOf('const EXCLUDE = {');
  assert.ok(exIdx > 0, 'EXCLUDE 必须是带 reason 字段的对象表（旧的 new Set 形态不许回潮）');
  const exBlock = src.slice(exIdx, src.indexOf('};', exIdx) + 2);
  const items = exBlock.match(/^\s*'[^']+'\s*:\s*\{/gm) || [];
  assert.ok(items.length <= 2, `EXCLUDE 条目不得超过 2 条（实测 ${items.length}）——排除一支就是少跑一道真验`);
  for (const it of items) {
    const key = it.trim().split(':')[0];
    const body = exBlock.slice(exBlock.indexOf(it), exBlock.indexOf('}', exBlock.indexOf(it)) + 1);
    assert.ok(/reason\s*:/.test(body), `EXCLUDE 条目 ${key} 缺 reason 字段——不写清理由不准排除`);
  }

  // ② 8 支浏览器工具族必须在 SERIAL 块内（旧注释说它们「依赖真实 8787」是错的，已逐支核实）
  const seIdx = src.indexOf('const SERIAL = new Set([');
  assert.ok(seIdx > 0, 'SERIAL 档必须还在');
  const seBlock = src.slice(seIdx, src.indexOf(']);', seIdx) + 3);
  for (const f of ['e2e-browser-capture.mjs', 'e2e-browser-click.mjs', 'e2e-browser-key.mjs', 'e2e-browser-scroll.mjs',
    'e2e-browser-select.mjs', 'e2e-browser-stealth.mjs', 'e2e-browser-type.mjs', 'e2e-harvest.mjs']) {
    assert.ok(seBlock.includes(`'${f}'`), `${f} 必须在串行档里跑（T152 收编·不许再掉出门禁）`);
    assert.ok(!exBlock.includes(`'${f}'`), `${f} 不许再被排除`);
  }

  // ③ 自足判定只许有一把尺（needsUiBase），旧启发式不许回潮
  // T154 起同一条 import 还带上了 isParallelCandidate（发现规则也归唯一真源），故按「有没有从守卫里取 needsUiBase」判
  assert.ok(/import \{[^}]*\bneedsUiBase\b[^}]*\} from '\.\/_iso-guard\.mjs'/.test(src), '自足判定必须用守卫导出的唯一真源 needsUiBase');
  assert.ok(!/selfContained\s*=\s*src\.includes\('DIST_ENTRY'\)/.test(src), '旧的 DIST_ENTRY 启发式不许回潮（两把尺必然走偏）');
  // ④ 串行档收尾也得按真源判自足（旧代码一律 selfContained:false，会给自足脚本白套一层隔离壳）
  assert.ok(!/manifest\.push\(\{\s*file:\s*f,\s*selfContained:\s*false\s*\}\)/.test(src), '串行档收尾不许再把件件当「非自足」');
  // ⑤ 串行复验（2026-09-13·并发负载间歇族收口）：并发红必须串行复跑一次、真失败照样红、复验绿如实点名——
  //   「撞上→单跑复验」的人肉纪律由门禁自己执行（recsave/ime-window/rpa-hardening 三连单跑全绿教会我们的）。
  assert.ok(/serial-recheck/.test(src), '串行复验必须在（serial-recheck 段），并发红不许直接判死');
  assert.ok(/async function runOne/.test(src), '跑一件必须收口进 runOne 单源（并发档与复验共用）');
  assert.ok(/负载间歇/.test(src), '复验绿必须如实点名「并发负载间歇」（绝不悄悄算过）');
});

// 整行注释先剥掉再判——2026-09-06 反向自检实测：把 `run('性能基线…')` 那一行注释掉，
//   旧写法（直接对整份源码套正则）照样放行＝这道闸红不了。注释里提一嘴不算「真被调起来」。
const stripLineComments = (s: string) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

test('T152/T154 verify required：并行 e2e / 覆盖率（兼后端全量）/ 性能基线三道必跑项都挂上了（且启动链断言仍在末尾）', () => {
  const verify = stripLineComments(fs.readFileSync(fileURLToPath(new URL('../../../scripts/verify.mjs', import.meta.url)), 'utf8'));
  // 按「真被 run() 调起来的实参数组」判，不按裸字面量——否则注释/提示里提一嘴就能骗过这道闸（实测过）
  // T154：新手引导与界面对照改由并行门禁跑（逐字等价·下一条测试逐支钉死），这里换成本轮新挂的两道。
  const invoked: Array<[RegExp, string]> = [
    [/run\([^;]*\['test\/e2e-parallel\.mjs'\]/, 'e2e 并行门禁 node test/e2e-parallel.mjs'],
    [/run\([^;]*\['scripts\/perf-baseline\.mjs'\]/, '性能基线 node scripts/perf-baseline.mjs'],
    [/run\([^;]*\['scripts\/coverage-gate\.mjs'\]/, '覆盖率门禁（兼后端全量套件）node scripts/coverage-gate.mjs'],
    [/run\([^;]*\['scripts\/fault-tests\.mjs'\]/, '故障注入 node scripts/fault-tests.mjs'],
    [/run\([^;]*\['scripts\/source-gates\.mjs'\]/, '源码门禁 node scripts/source-gates.mjs'],
    [/run\([^;]*\['scripts\/startup-check\.mjs'\]/, '启动链断言 node scripts/startup-check.mjs'],
    [/run\([^;]*\['scripts\/test-manifest\.mjs'\]/, '测试资产清单 node scripts/test-manifest.mjs'],
    // 绊线的几颗钉子都限定在所属函数体里（`(?:(?!\n\}\n)[\s\S])*?` 走不出顶格的「}」）：2026-09-11 核验实测，
    //   旧写法 `function run\([\s\S]*?` 能一路跨出 run()——把核对挪进一个从不被调用的函数、把开跑前拍照挪进死代码，照样全绿。
    //   「红了记哪几行 / 落报告 / 退出、跳过记一行」的判定本身在 settleStageTripwire，由 real-backup-tripwire.test.ts 行为级钉住；
    //   这里只钉接线：run() 里真核、真把结果交给它、真把「退出」递成 process.exit、真按它的回话收工。
    [/^try \{\n {2}realBackupSnap0 = snapshotRealBackups\(\);/m, '开跑前给本机真备份目录拍照（顶层，不在任何函数里）'],
    [/createStageGuard\(\{\s*snapshot0: realBackupSnap0,/, '守卫拿开跑前那张照片当底片'],
    [/function run\((?:(?!\n\}\n)[\s\S])*?const tw = realBackupGuard\.check\(label\);/, '每一关跑完都核一次本机真备份目录（绊线·就在 run() 里）'],
    [/function run\((?:(?!\n\}\n)[\s\S])*?settleStageTripwire\(tw, (?:(?!\n\}\n)[\s\S])*?writeReport,(?:(?!\n\}\n)[\s\S])*?exit: \(code\) => process\.exit\(code\),(?:(?!\n\}\n)[\s\S])*?if \(twNext === 'stopped'\) return;/, '绊线结果交给 settleStageTripwire，落报告与真退出都递进去，停了就不再往下走'],
    [/function writeReport\((?:(?!\n\}\n)[\s\S])*?formatTripwireSummary\(realBackupTally\)/, '落报告时打绊线收尾汇总（全都没核成要明说）'],
  ];
  for (const [re, label] of invoked) {
    assert.ok(re.test(verify), `verify.mjs 的 required 档必须真调起「${label}」（不是只在注释里提一句）`);
  }
  assert.ok(verify.includes('_smoke_t81.mjs'), 'required 必须带上客户交接冒烟（T146 改名后靠 existsSync 自动跳过）');
  // 生产日志零新增：跑完门禁真实数据根当日日志一行都不该多（8787 常驻时降级为警告·绝不假红）
  assert.ok(verify.includes('生产日志'), 'required 末尾必须有「生产日志零新增」核对');
  assert.ok(verify.includes('prodBackendAlive'), '生产实例在跑时必须降级为警告（否则用户本机常驻 8787 会天天假红）');
  // T154：入库报告的新鲜度提醒必须在（只警告不拦——刚 clone 的仓库照样能跑 verify）
  assert.ok(/warnStaleReports\(\);?/.test(verify) && verify.includes('超 7 天'), 'required 必须先提醒入库门禁报告的新鲜度（超 7 天警告）');
  assert.ok(!/process\.exit\([\s\S]{0,40}超 7 天/.test(verify), '报告过期只许警告，绝不许拦（拦了刚 clone 的干净仓库就跑不了 verify）');
});

// ═══ T154 · 「去重不缩面」的真验收（2026-09-06）═══
//   去重的意思是「同一支不跑两遍」，绝不是「少跑一支」。下面逐支指出每一个摘掉的门禁在别处仍被跑到；
//   谁把它们从并行门禁里排掉、或把自足判定改了让调用方式不再等价，这里立刻红。
test('T154 去重不缩面：摘掉的三支自足 e2e 与四支界面对照，仍逐支被并行门禁按同样方式跑到', async () => {
  const testDir = fileURLToPath(new URL('./', import.meta.url));
  const guard = await import('../test/_iso-guard.mjs');
  const isParallelCandidate = guard.isParallelCandidate as (n: string) => boolean;
  const needsUiBase = guard.needsUiBase as (s: string) => boolean;

  // ① 三支自足 e2e 仍在并行门禁的发现范围内，且仍是「自足」——编排器对自足件的调用是 node test/<file>，
  //    与原 required 里那一行逐字相同。任何一条不成立，去重就变成了「少跑一支」。
  for (const f of ['e2e-rpa.mjs', 'e2e-security-p0.mjs', 'e2e-onboarding.mjs']) {
    assert.ok(fs.existsSync(path.join(testDir, f)), `${f} 必须还在`);
    assert.ok(isParallelCandidate(f), `${f} 必须仍在并行门禁发现范围`);
    assert.ok(!needsUiBase(fs.readFileSync(path.join(testDir, f), 'utf8')),
      `${f} 必须仍是自足脚本（否则并行门禁会给它套隔离壳，与原 required 那行不再等价）`);
  }
  // ② 四支 parity 仍在发现范围内，且仍是「要基址」型——并行门禁会用 _run-rpa-isolated 包，
  //    与 npm run e2e:parity 的定义逐字相同。
  const parity = ['headless-skills-parity.mjs', 'headless-studio-parity.mjs', 'headless-chathome-parity.mjs', 'headless-channel-parity.mjs'];
  for (const f of parity) {
    assert.ok(isParallelCandidate(f), `${f} 必须仍在并行门禁发现范围`);
    assert.ok(needsUiBase(fs.readFileSync(path.join(testDir, f), 'utf8')), `${f} 必须仍是「要基址」型`);
  }
  const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { scripts: Record<string, string> };
  for (const f of parity) {
    assert.ok(String(pkg.scripts['e2e:parity'] || '').includes(f), `e2e:parity 独立入口必须仍点名 ${f}（定向复跑的路不许断）`);
  }
  // ③ 排除表必须仍是空的（排一支＝少跑一道真验）
  const par = fs.readFileSync(path.join(testDir, 'e2e-parallel.mjs'), 'utf8');
  const exBlock = par.slice(par.indexOf('const EXCLUDE = {'), par.indexOf('};', par.indexOf('const EXCLUDE = {')) + 2);
  assert.deepEqual(exBlock.match(/^\s*'[^']+'\s*:\s*\{/gm) || [], [], '排除表必须仍为空——去重的同时把件排掉就是缩面');
  // ④ 发现规则与自足判定都只许有一把尺（清单脚本与编排器共用）
  assert.ok(par.includes("import { needsUiBase, isParallelCandidate } from './_iso-guard.mjs'"),
    '并行门禁的两把尺都必须来自 _iso-guard.mjs 唯一真源');
  const manifest = fs.readFileSync(fileURLToPath(new URL('../../../scripts/test-manifest.mjs', import.meta.url)), 'utf8');
  assert.ok(manifest.includes("from '../apps/backend/test/_iso-guard.mjs'"), '清单脚本必须现读同一把尺，绝不另抄一份正则');
});

test('T154 去重不缩面：required 不再重复跑 tsc/vue-tsc，但 npm run typecheck 那条路仍三档全跑', () => {
  const raw = fs.readFileSync(fileURLToPath(new URL('../../../scripts/verify.mjs', import.meta.url)), 'utf8');
  const verify = stripLineComments(raw);
  const reqBlock = verify.slice(verify.indexOf("suite === 'security'"));
  assert.ok(reqBlock.length > 500, 'required 段没找到（锚点漂了）');
  assert.ok(!/run\([^;]*\['tsc', '--noEmit'\]/.test(reqBlock) && !/run\([^;]*\['vue-tsc', '--noEmit'\]/.test(reqBlock),
    'required 档不得再重复跑 tsc/vue-tsc（npm run build 已经真编译过两端，类型错在 build 那步就红）');
  // ★ 铁律 0 的反向闸：TYPES() 是 npm run typecheck 走的那条共用路，砍成只剩引擎就是把一条能用的路打死。
  //   判定必须**只看 TYPES 的函数体**——2026-09-06 反向自检实测：跨整份源码的非贪婪匹配会一路吃到
  //   后面注释里的「tsc/vue-tsc」，把砍空的 TYPES() 也放行了。
  const tStart = verify.indexOf('const TYPES = () => {');
  assert.ok(tStart >= 0, 'TYPES() 必须还在（npm run typecheck 就走它）');
  const tBody = verify.slice(tStart, verify.indexOf('};', tStart));
  for (const k of ["['tsc', '--noEmit']", "['vue-tsc', '--noEmit']", 'compileall']) {
    assert.ok(tBody.includes(k), `TYPES()（npm run typecheck 走的那条）必须仍然三档全跑，缺了 ${k}`);
  }
  const aStart = verify.indexOf('const TYPES_AFTER_BUILD = () => {');
  assert.ok(aStart >= 0, 'required 专用的精简档必须在');
  assert.ok(verify.slice(aStart, verify.indexOf('};', aStart)).includes('compileall'), '精简档必须仍补引擎 compileall');
});

test('T154 故障注入：默认档只剩真独立的 test/fault，storage/scheduler 降为可点名的独立入口（能力一条不减）', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../../../scripts/fault-tests.mjs', import.meta.url)), 'utf8');
  const g = src.slice(src.indexOf('const GROUP_DIRS = {'), src.indexOf('};', src.indexOf('const GROUP_DIRS = {')) + 2);
  assert.ok(g.includes("runtime: 'apps/backend/test/fault'"), 'test/fault 必须留在默认档——它是本脚本唯一跑得到的真验（T97）');
  assert.ok(!g.includes("'apps/backend/test/storage'") && !g.includes("'apps/backend/test/jobs'"),
    'storage/jobs 已在 npm test glob 里，默认档不该再跑第二遍');
  const extra = src.slice(src.indexOf('const EXTRA_GROUPS = {'), src.indexOf('};', src.indexOf('const EXTRA_GROUPS = {')) + 2);
  for (const d of ['apps/backend/test/storage', 'apps/backend/test/jobs']) {
    assert.ok(extra.includes(`'${d}'`), `${d} 必须仍留在 --group 可点名的入口里（定向复跑的路不许断）`);
  }
  assert.ok(src.includes('ALL_GROUPS[wantGroup]'), '--group 必须到全表里查（否则 storage/scheduler 点名也跑不了）');
  // test/fault 绝不许被塞进 npm test 的 glob（并发池里「高负载零误杀」必然偶发红）
  const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { scripts: Record<string, string> };
  assert.ok(!/test\/fault\//.test(pkg.scripts.test || ''), 'test/fault 不许进 npm test 的 glob（它要独占一次 spawn）');
});

test('T154 e2e-videocrawl 终于有人跑它：并行门禁收进 .test.ts + package.json 有独立入口', async () => {
  const guard = await import('../test/_iso-guard.mjs');
  const isParallelCandidate = guard.isParallelCandidate as (n: string) => boolean;
  assert.ok(isParallelCandidate('e2e-videocrawl.test.ts'), '自足的 .test.ts 验收件必须进并行门禁发现范围');
  assert.ok(!isParallelCandidate('e2e-parallel.mjs'), '编排器自己绝不许进清单（否则递归自跑）');
  assert.ok(!isParallelCandidate('regression-chat.test.ts'), '普通回归测试不属并行门禁（它们归 npm test glob）');
  const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { scripts: Record<string, string> };
  assert.ok(String(pkg.scripts['e2e:videocrawl'] || '').includes('e2e-videocrawl.test.ts'), 'package.json 必须有 e2e:videocrawl 独立入口');
  const par = fs.readFileSync(fileURLToPath(new URL('../test/e2e-parallel.mjs', import.meta.url)), 'utf8');
  assert.ok(par.includes('e2eCommand(file, selfContained)'), '并发档与串行复验必须共用抽出的命令真源');
  const { e2eCommand } = await import('../test/_e2e-runner.mjs');
  const ts = e2eCommand('e2e-videocrawl.test.ts', true);
  assert.equal(ts.command, process.execPath, '.test.ts 必须由当前 Node 加载，不得经 npx/cmd');
  assert.equal(ts.args[0], fileURLToPath(import.meta.resolve('tsx/cli')), 'tsx CLI 必须经 import.meta.resolve 定位');
  assert.deepEqual(ts.args.slice(1), ['--test', 'test/e2e-videocrawl.test.ts']);
  const mjs = e2eCommand('e2e-rpa.mjs', true);
  assert.equal(mjs.command, process.execPath, '.mjs 同样必须使用当前 process.execPath');
});

test('T152 截图卫生：3 支证据图脚本改落临时工件目录；.gitignore 兜底；仓库里零 _*.png 入库', () => {
  const repo = new URL('../../../', import.meta.url);

  // ① 三支脚本不许再往 apps/backend 根写 png
  for (const f of ['headless-rpa-hardening.mjs', 'headless-rpa-keys-manual.mjs', 'headless-rpa-repair.mjs']) {
    const src = fs.readFileSync(fileURLToPath(new URL('../test/' + f, import.meta.url)), 'utf8');
    assert.ok(src.includes('artifactsDir('), `${f} 必须把证据图落 artifactsDir（临时工件目录）`);
    assert.ok(!/path:\s*'_[^']*\.png'/.test(src), `${f} 不许再用裸相对路径写 png（那会落进 apps/backend 工作树）`);
    assert.ok(!/path\.resolve\(`_[^`]*\.png`\)/.test(src), `${f} 不许再 path.resolve 到工作目录写 png`);
  }

  // ② .gitignore：新规则加上、老规则不许丢
  const gi = fs.readFileSync(fileURLToPath(new URL('.gitignore', repo)), 'utf8');
  assert.ok(gi.includes('apps/backend/_*.png'), '.gitignore 必须兜底忽略 apps/backend/_*.png');
  assert.ok(gi.includes('apps/backend/test/_*.png'), '.gitignore 老规则 apps/backend/test/_*.png 不许丢');

  // ③ 仓库里一张 _*.png 都不该入库（没 git 的环境如实跳过，绝不因缺 git 假红）
  let tracked: string[] | null = null;
  try {
    // `-c core.quotepath=false` + `-z`：**这一条不加就是假绿**——不带开关时含非 ASCII 的路径
    //   回来是 `"…\346\217\222.png"` 这种 C 转义带引号的形态，结尾多一个引号，
    //   下面 `\.png$` 当场匹配不上 ⇒ 一张**中文名**的 _*.png 入了库，这道闸一个字都看不见。
    //   （2026-09-10 P15 实测：本仓当前有 10 条被跟踪路径长这样。）
    tracked = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], { cwd: fileURLToPath(repo), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
      .split('\0')
      .filter((l) => /(^|\/)_[^/]*\.png$/.test(l.trim()));
  } catch {
    console.log('  ⓘ 本环境没有可用的 git（打包验证目录/源码导出副本），入库散图这条如实跳过');
  }
  if (tracked) assert.deepEqual(tracked, [], '这些验收散图不该入库（git rm --cached 出库，本地文件留着）');
});

// —— T61（2026-09-05）：根验证结果必须落盘、且落盘的 json 真能入库 ——
//   两个真源一起钉：① verify.mjs 成功失败都写 qa_reports/verify-*.json（唯一写入点 writeReport）；
//   ② .gitignore 的白名单必须**真生效**——写成目录级 `/qa_reports/` 时 git 根本不下探该目录、`!` 那行形同虚设
//      （2026-09-05 隔离仓实测），所以这里直接问 git 本人，不只比字符串。
test('T61 验证结果落盘：verify.mjs 成功失败都写 json + qa_reports 白名单真生效', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const verify = fs.readFileSync(path.join(repoRoot, 'scripts/verify.mjs'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(verify.includes('qa_reports'), 'verify 必须往 qa_reports 落结果');
  assert.ok(/verify-\$\{sha\}-\$\{stamp\(/.test(verify), '文件名必须是 verify-<sha>-<时间戳>.json');
  assert.ok(/function writeReport\(/.test(verify), '必须有唯一写入点 writeReport（今后新增 suite 只挂这里）');
  assert.ok(verify.includes('writeReport(finalStatus)') && verify.includes("writeReport('failed')") && verify.includes('verificationStatus(SUITES)'),
    '成功、失败与未验都要按真实聚合状态落盘（失败也写＝绝不「一红就失忆」，未验不得冒充 passed）');
  // 失败分支：先写盘再 exit（顺序钉死，否则失败跑永远拿不到结果 json）
  const failAt = verify.indexOf('根验证失败');
  const wrAt = verify.indexOf("writeReport('failed')", failAt);
  const exitAt = verify.indexOf('process.exit(', failAt);
  assert.ok(failAt >= 0 && wrAt > failAt && wrAt < exitAt, '失败分支必须「先落盘再退出」');
  assert.ok(/gitSha|rev-parse/.test(verify) && verify.includes('process.version'),
    '结果 json 必须带 git sha 与 node 版本（可追溯）');
  // 落盘出错绝不许把本来全绿的验证拖红（附带产物污染主结论＝弱化门禁）
  assert.ok(/catch \(e\)[\s\S]{0,200}console\.warn\([\s\S]{0,80}结果落盘失败/.test(verify),
    '写盘失败只许 warn 一行，绝不改变验证结论');

  const gi = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/^\/qa_reports\/\*$/m.test(gi), 'qa_reports 必须按内容级 /qa_reports/* 忽略');
  assert.ok(!/^\/qa_reports\/$/m.test(gi), '不许留目录级 /qa_reports/——会让下面的白名单永远不生效');
  assert.ok(/^!\/?qa_reports\/verify-\*\.json$/m.test(gi), '必须白名单 verify 结果 json');

  // 真问 git：白名单那条必须是「最后命中」的规则（-v 输出以 ! 开头的规则＝不忽略）
  if (fs.existsSync(path.join(repoRoot, '.git'))) {
    let out = '';
    try {
      out = execFileSync('git', ['check-ignore', '-v', '--no-index', 'qa_reports/verify-probe-00000000-0000.json'],
        { cwd: repoRoot, encoding: 'utf8' });
    } catch { /* 一条规则都没命中＝不忽略，同样算过 */ }
    if (out.trim()) {
      assert.ok(/\.gitignore:\d+:!/.test(out),
        `verify 结果 json 必须能入库，但 git 说最后命中的是忽略规则：${out.trim()}`);
    }
    // 反向：同目录其它产物必须仍被忽略（保护不许被这次白名单捅漏）
    let other = '';
    try {
      other = execFileSync('git', ['check-ignore', '-v', '--no-index', 'qa_reports/some-report.docx'],
        { cwd: repoRoot, encoding: 'utf8' });
    } catch { /* 同上 */ }
    assert.ok(/\.gitignore:\d+:\/qa_reports\/\*/.test(other), 'qa_reports 里非 verify 产物必须照旧忽略');
  }
});

// —— 冒烟脚本收尾写法门禁（2026-09-05）——
//   （T146 已把这五支改名成 e2e-customers-t8*.mjs 收进 e2e-parallel；下面的名单按两种命名一起收，改名前后都盯得住。）
//   病根：五支客户交接冒烟原来都在 process.on('exit') 里调 child.kill()，那是在 libuv 已开始拆台时去动
//   ChildProcess 句柄，Windows 上撞 uv 断言（src\win\async.c:76）——断言全过、进程却以 0xC0000409 崩、退出码非 0。
//   这些脚本此前从不被看退出码所以一直没露头，2026-09-05 挂进必跑门禁后当场红；回退到开工前源码重建同样 3 跑 3 崩，
//   确认是既有缺陷。**这批**（`_smoke_*` / `e2e-customers-*`）已统一到 test/_smoke-teardown.mjs：正常路先 kill
//   再等子进程真收尾，兜底钩子只按 pid 发信号。
//   **「统一」到此为止，别读成全仓统一**（2026-09-08 第五轮返工更正：上一版这里写的是「收尾已统一到
//   test/_smoke-teardown.mjs」，读起来像全仓都改完了——实测全树 grep `process.on('exit'`，test/ 下另有 7 支
//   自己挂钩子、teardown 里对 ChildProcess 句柄调 .kill() 的脚本，写法与当年一模一样）。那 7 支写在下面
//   KNOWN_OWN_HOOKS 台账里，本条闸的取材正则看不见它们；台账只许缩短，多一支当场红。
test('冒烟脚本收尾：一律走共用件，退出钩子里绝不碰子进程句柄（防 0xC0000409 回潮）', () => {
  const dir = new URL('./', import.meta.url);
  const smokes = fs.readdirSync(dir).filter((f) => /^(_smoke_|e2e-customers-).*\.mjs$/.test(f));
  assert.ok(smokes.length >= 5, `冒烟脚本应有 ≥5 支，实得 ${smokes.length}`);
  const bad: string[] = [];
  for (const f of smokes) {
    const src = fs.readFileSync(new URL('./' + f, import.meta.url), 'utf8');
    if (!src.includes("from './_smoke-teardown.mjs'")) bad.push(`${f} 未走共用收尾件`);
    if (/process\.on\('exit'/.test(src)) bad.push(`${f} 自己挂了退出钩子（收尾归共用件，别各写一份）`);
    if (/child\.kill\(\)/.test(src)) bad.push(`${f} 仍直接调 child.kill()（碰句柄就可能撞 uv 断言，改走 finishSmoke）`);
    if (/(?<!await )(?<!\w)process\.exit\(/.test(src)) bad.push(`${f} 仍裸调 process.exit（要走 await finishSmoke，否则子进程与临时目录留残）`);
  }
  assert.deepEqual(bad, [], '冒烟收尾写法回潮：' + bad.join('；'));
  // ── 「统一」只统一了这一批：仍自己挂退出钩子的脚本台账（2026-09-08 第五轮返工补）────────────────
  //   本条闸的取材是 `/^(_smoke_|e2e-customers-).*\.mjs$/`，而 test/ 下**另有 7 支**脚本自己写着
  //   `process.on('exit', teardown)`、teardown 里对 ChildProcess 句柄调 `.kill()`——与当年出事的写法一模一样，
  //   闸的取材一辈子看不见它们（复核 2026-09-08 点名 6 支，实测是 7 支：还有 _run-rpa-isolated.mjs）。
  //   其中 e2e-autostart / e2e-shutdown / e2e-minimal-mode 挂在 apps/backend/package.json 的 verify:isolated 上、
  //   用 `&&` 串着，退出码是被看的——处境与当年那五支挂进门禁那天一样。
  //   这些文件不在本卡的改动范围里（改它们要连着各自的收尾语义一起验），所以这里**先把事实钉成台账**：
  //   名单只许缩短，多出一支当场红。这条断言不假装它们已经修好了，它只保证「不再悄悄多一支」。
  //   ★2026-09-13 六支已改走共用件（exit 兜底只按 pid 发信号 + 正常路 waitKill 等真退出再删目录）删出台账；
  //   剩 _run-rpa-isolated.mjs 一支刻意保留自己的钩子：它的兜底带「证据保全 rm（重试 10 次）」与退出码照传语义，
  //   且钩子里已是 process.kill(pid) 按 pid 发信号（批 22/23 修过两道）。
  const KNOWN_OWN_HOOKS = ['_run-rpa-isolated.mjs'];
  const ownHooks = fs.readdirSync(dir).filter((f) => f.endsWith('.mjs') && f !== '_smoke-teardown.mjs'
    && /process\.on\('exit'/.test(fs.readFileSync(new URL('./' + f, import.meta.url), 'utf8'))).sort();
  assert.deepEqual(ownHooks, KNOWN_OWN_HOOKS,
    '「仍自己挂退出钩子」的脚本名单变了。多出来的：改走 test/_smoke-teardown.mjs（钩子里只许 process.kill(<pid>)，绝不碰句柄）；'
    + '改好一支就把它从这张台账里删掉——台账只许缩短。实得：' + ownHooks.join('、'));
  // ── 兜底钩子「绝不碰 ChildProcess 句柄」这一条（2026-09-08 返工重写）────────────────
  //   现状先说清楚，免得后人误以为它已经被行为测试兜住了：
  //   · 共用件的**行为**确实真跑了（apps/backend/test/unit/smoke-teardown.test.ts）：真起子进程、
  //     真调 finishSmoke / registerSmokeCleanup，断言退出码原样带出、子进程真被 kill 且真被等到收尾、
  //     临时目录真被删、异常路径下真错误如实冒出来；那份测试做过反向自检（去掉「等收尾」那段、
  //     去掉删目录那句，各自当场红）。
  //   · 但**有一条在本机没能复现**：把兜底钩子改回当年的 `c.kill()`（碰句柄）之后三跑三绿——
  //     0xC0000409 那种「libuv 拆台阶段碰句柄」的崩法这台机器上没被触发。所以「绝不碰句柄」
  //     今天靠的是下面这段**源码审计**，不是行为测试。
  //   为什么不是原来那两行正则：原来第二条写的是 `/process\.on\('exit'[\s\S]{0,400}?c\.kill\(\)/`，
  //   两处毛病都实测过——
  //     ① 只挡「空参 c.kill()」这一种写法。`c.kill('SIGTERM')` / `c.unref()` / `c.disconnect()` /
  //        `c.stdin.destroy()` / `const h = c; h.kill()` 五种同类写法**全部放行**（改闸前逐条打在
  //        共用件上真跑过：两行正则都过、unit/smoke-teardown.test.ts 3/3 绿、本套件 21/21 绿）；
  //     ② 那个 400 字窗口是靠距离侥幸不误报——改闸前实测，钩子起点到最近的 `c.kill()` 相隔 1394 字。
  //        `_smoke-teardown.mjs` 一变短、或 finishSmoke 挪上去，这条闸就会**假红**。
  //   2026-09-07 首版改成了「按语法块取钩子体 + 白名单正则扫钩子体」；**2026-09-08 第三轮返工又推翻了它**
  //   ——复核逐条打进 10 种邻居写法，10 种全部放行（`c?.kill()` 离它挡住的 B2 `c.kill()` 只差一个问号），
  //   而那一版的注释写着「调任何方法一律违例」「默认拒绝 + 完备分类」。现在整段换成 **TypeScript AST 污点传播**
  //   （判据见文件末尾 auditExitHook 的头注，含**已知认不出**清单）。
  //   **2026-09-08 第四轮又推翻了它的一半**：AST 那一版的 `levelOf` 对「没写进 if 链的节点」一律
  //   `return null`＝无污点＝放行，于是 `(0, c).kill()`（离 B2 只差 4 个字符）、`{ h: c }`、`h ||= c`、
  //   `new Killer(c)`、`throw c` …… 九种整份零违例——端到端实测：把 `(0, c).kill()` 注入**真的**
  //   `_smoke-teardown.mjs:16`，这条闸与 unit/smoke-teardown.test.ts 双双照绿。这一轮把「未识别」那一支
  //   翻成拒绝（见头注「未识别那一支在哪」），同一次注入当场红。新语料 R1..R21。
  // 反例语料：钩子体逐条换成下面这些写法，必须条条被认出来。样本是**手写整份模块**、不去改真文件，
  // 一来免得读盘被文本闸量具计成源码文本断言，二来样本自己就说明了形状（GOOD 是与真实现同形的对照组）。
  // 四个旋钮都有默认值、默认拼出来的那份与上一版**逐字相同**；旋钮是给收官轮新增的三条规则
  // （审计面 / 污点源 / 签字表）造样本用的：多一个形参 / 多一条模块级声明 / 把 arr 的实现改掉 / 给钩子加形参。
  const mkModule = (body: string, o: { params?: string; pre?: string; arrImpl?: string; hookArgs?: string } = {}): string => [
    "import { rmSync } from 'node:fs';",
    `const arr = (x) => ${o.arrImpl ?? '(Array.isArray(x) ? x : [x]).filter(Boolean)'};`,
    ...(o.pre ? [o.pre] : []),
    `export function registerSmokeCleanup(${o.params ?? 'children, roots'}) {`,
    `  process.on('exit', (${o.hookArgs ?? ''}) => {`,
    `    ${body}`,
    '    for (const r of arr(roots)) { try { rmSync(r, { recursive: true, force: true }); } catch {} }',
    '  });',
    '}',
  ].join('\n');
  const GOOD = 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }';
  const corpus: Array<[string, string]> = [
    ["B1 pid 发信号后再 c.kill('SIGTERM')", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c.kill('SIGTERM'); } catch {} }"],
    ['B2 c.kill() 空参（当年出事的原形）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c.kill(); } catch {} }'],
    ['B3 c.unref()', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c.unref(); } catch {} }'],
    ['B4 c.disconnect()', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c.disconnect(); } catch {} }'],
    ['B5 c.stdin.destroy()（先拿到句柄的子对象再动手）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c.stdin.destroy(); } catch {} }'],
    ['B6 别名转手 const h = c; h.kill()', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const h = c; h.kill(); } catch {} }'],
    ['B7 换个遍历形状（量具认不出就不许放行）', 'children.forEach((c) => { try { process.kill(c.pid); } catch {} });'],
    ['B8 只删目录不发信号（子进程留成僵进程）', 'for (const c of arr(children)) { void c; }'],
    // ── N1..N9：2026-09-08 复核逐条打进首版白名单正则、**10 种全部放行**的邻居写法 ──
    ['N1 c["kill"]() 方括号取方法名', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c["kill"](); } catch {} }'],
    ['N2 let h; h = c; h.kill()（转手但不带声明符）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); let h; h = c; h.kill(); } catch {} }'],
    ['N3 nuke(c) 把句柄传给钩子体外的函数再动手', 'const nuke = (x) => x.kill(); for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); nuke(c); } catch {} }'],
    ['N4 const { kill } = c; kill.call(c)', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const { kill } = c; kill.call(c); } catch {} }'],
    ['N5 const [first] = arr(children); first.kill()（数组解构）', 'const [first] = arr(children); if (first) first.kill(); for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }'],
    ["N6 const m = 'kill'; c[m]()（方法名存在变量里）", "const m = 'kill'; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c[m](); } catch {} }"],
    ['N7 arr(children).map((x) => x.kill())（for-of 走过场·真动手在回调里）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } arr(children).map((x) => x.kill());'],
    ['N8 const kids = arr(children); kids[i].kill()（下标取元素）', 'const kids = arr(children); for (let i = 0; i < kids.length; i++) { try { if (kids[i].pid) process.kill(kids[i].pid); kids[i].kill(); } catch {} }'],
    ['N9 c?.kill()（离 B2 只差一个问号）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c?.kill(); } catch {} }'],
    // ── K1..K3：必修 0 点名的三条——首版「钩子体里有 `process.kill(` 字样就算发过信号」全部放行 ──
    ['K1 process.kill(0)（0＝杀整个进程组，含自己）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(0); } catch {} }'],
    ['K2 process.kill(process.pid)（自杀）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(process.pid); } catch {} }'],
    ["K3 只在字符串里出现 'process.kill('（B8 靠一个字符串就骗过首版）", "for (const c of arr(children)) { const note = 'process.kill('; void note; void c; }"],
    // K4/K5：2026-09-08 第四轮按 git diff 机械清点决策点时，isPidRead 的两支「关掉照样全绿」＝零覆盖，
    // 各补一条能单独逼红它的样本（都是真写得出来的手滑写法）。
    ['K4 process.kill(c.exitCode)（读的是放行属性、但不是 pid）', 'for (const c of arr(children)) { try { if (c.exitCode) process.kill(c.exitCode); } catch {} }'],
    ['K5 process.kill()（一个实参都不给）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(); } catch {} }'],
    // ── 解析不了就判红（不判绿）──
    ['P1 语法坏掉（量具读不懂时一律判红）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid) } catch {}'],
    // ── M 组：变异测试（2026-09-08）打出「关掉这条规则、语料照样全红」的那几处，各补一条能单独逼红它的样本。
    //    每条都刻意让**别的规则接不住**：正经的 for-of + process.kill(c.pid) 先把「认不出遍历形状」
    //    与「没按 pid 发信号」两条兜底喂饱，剩下的红只可能来自被测的那一条规则。 ──
    ['M1 process.on(\'exit\', 传函数名进去)（量具跟不进去就不许放行）', "process.on('exit', bye); for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }"],
    ['M2 [...children] 展开出来的还是集合', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } for (const d of [...children]) { d.kill(); }'],
    ['M3 children || [] 兜底写法', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const alt = children || []; for (const d of arr(alt)) { d.unref(); }'],
    ['M4 children ? children : [] 三元写法', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const alt2 = children ? children : []; for (const d of arr(alt2)) { d.disconnect(); }'],
    ['M5 只读不调：const s = c.stdin（拿到子对象就能接着调方法）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const s = c.stdin; void s; } catch {} }'],
    ['M6 只读不调：读集合的非 .length 属性', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const meta = children.meta; void meta;'],
    ['M7 只读不调：c["stdin"] 用下标取句柄的子对象', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const k = c["stdin"]; void k; } catch {} }'],
    ['M8 把句柄写进钩子体外的对象（box.last = c）', 'const box = {}; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); box.last = c; } catch {} }'],
    ['M9 把句柄 return 出钩子体', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); if (c.killed) return c; } catch {} }'],
    ['M10 把集合当函数调（f()）', 'const f = arr(children); for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } f();'],
    ['M11 只解构不调：const { stdin } = c', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const { stdin } = c; void stdin; } catch {} }'],
    ['M12 下标取元素后调方法（kids[0].kill()）', 'const kids = arr(children); for (const c of kids) { try { if (c.pid) process.kill(c.pid); } catch {} } kids[0].kill();'],
    // 放行名单放行的是**读**这四个属性，不是**调**它们：c.killed() 只有「以污点为 receiver 的调用一律违例」那条拦得住。
    ['M13 把放行属性当方法调（c.killed()）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c.killed(); } catch {} }'],
    // ── R 组：2026-09-08 第四轮返工。复核把上一版 auditExitHook 原样抽成独立模块喂样本，下面九种
    //    **整份零违例**（`auditExitHook` 返回 `[]`）——病根是同一处：`levelOf` 对任何没写进 if 链的
    //    节点一律 `return null` ＝ 无污点 ＝ 放行。这九条原样抄进来（本机改判据前逐条复验过，九条全绿）。 ──
    ['R1 (0, c).kill()（逗号表达式·离 B2 只差 4 个字符）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); (0, c).kill(); } catch {} }'],
    ['R2 const h = (0, c); h.kill()', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const h = (0, c); h.kill(); } catch {} }'],
    ['R3 const o = { h: c }; o.h.kill()（对象字面量装句柄）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const o = { h: c }; o.h.kill(); } catch {} }'],
    ['R4 const o = { c }; o.c.kill()（简写属性）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const o = { c }; o.c.kill(); } catch {} }'],
    ['R5 Object.assign({}, { h: c })', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const o = Object.assign({}, { h: c }); o.h.kill(); } catch {} }'],
    ['R6 h ||= c（逻辑赋值不传播污点）', 'let h; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); h ||= c; } catch {} } if (h) h.kill();'],
    ['R7 const g = (x = c) => x.kill(); g()（默认参数带出去）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const g = (x = c) => x.kill(); g(); } catch {} }'],
    ['R8 new Killer(c)（NewExpression 走不到 checkCall）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); new Killer(c); } catch {} }'],
    ['R9 throw c（只管 ReturnStatement 就漏了它）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); if (c.killed) throw c; } catch {} }'],
    // R10/R11：默认拒绝那一支自己的语料——两种「判据里从没写过的形状」，靠兜底那一段认出来。
    ['R10 标签模板 tag`x${c}`（从没写进 if 链的形状·专钉兜底那一支）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const t = tag`x${c}`; t.kill(); } catch {} }'],
    ['R11 (0, c)()（把污点值当函数调·callee 不是标识符）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); (0, c)(); } catch {} }'],
    ['R12 reg[c] 用句柄当下标取出来的东西（下标位也带污点）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const t = reg[c]; t.kill(); } catch {} }'],
    // R13/R14 是 R7 的解构版：本轮自查时实测两条都放行（walk 走到 VariableDeclaration 就早退了，
    // 绑定模式里那几个 BindingElement 的默认值谁也没看）。
    ['R13 数组解构默认值 const [x = c] = []', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const [x = c] = []; x.kill(); } catch {} }'],
    ['R14 对象解构默认值 const { z: y = c } = {}', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const { z: y = c } = {}; y.kill(); } catch {} }'],
    // ── R15..R17：2026-09-08 第四轮按 git diff 机械清点决策点时，这三处「关掉照样全绿」＝零覆盖，
    //    各补一条能单独逼红它的样本（都先用正经 for-of + process.kill(c.pid) 把两条兜底喂饱）。 ──
    ['R15 从集合上解构取元素（const { 0: c0 } = arr(children)）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const { 0: c0 } = arr(children); c0.kill();'],
    ['R16 for-of 用体外声明的变量（let d; for (d of …)）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } let d; for (d of arr(children)) { d.unref(); }'],
    ['R17 只写不调：c.stdin = null（右边干净·左边是句柄的非放行属性）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); c.stdin = null; } catch {} }'],
    // `new c` 不带括号时 NewExpression.arguments 是 undefined——checkCall 里那句
    // `n.arguments ? [...] : []` 就是给它兜的（去掉那个三元当场抛 TypeError）。
    ['R18 new c（不带括号的 new·arguments 是 undefined）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const k = new c; k.kill(); } catch {} }'],
    // R19..R21：变异跑手打出「关掉照样全绿」的三处，各补一条能单独逼红它的样本。
    ['R19 nuke([children, children[0]])（集合与句柄混装·要按更严的一侧算）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } nuke([children, children[0]]);'],
    ['R20 数组洞 + 默认值 const [, y = c] = []', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const [, y = c] = []; y.kill(); } catch {} }'],
    ['R21 函数声明的形参默认值（g 自己不带污点，只有形参带）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); function g(x = c) { x.kill(); } g(); } catch {} }'],
    // ── Q 组：2026-09-08 第五轮返工。上一轮把 levelOf 的兜底翻成默认拒绝之后，复核自造的新形状仍有
    //    大批穿过去——病根不在兜底，是**兜底前面站着一排提前放行，值根本走不到兜底**。四处：
    //    ① walk 的 ForOf 分支不看「循环变量是别的形状」；② 绑定模式里的**计算键**谁也没走；
    //    ③ checkCall 的实参规则写死 `=== 'elem'`，COLLECTION 当实参一律放行；
    //    ④ 审计面入口只认字面 `process` + 字面 'exit'，几种等价写法整片看不见。
    //    下面这组**改判据前逐条注进真的 _smoke-teardown.mjs 端到端跑过**（跑闸 → 记退出码 → git checkout 还原），
    //    改前绝大多数闸 exit 0，其中 15 条连 unit/smoke-teardown.test.ts 一起 3/3 绿
    //    ＝真的在退出钩子里碰了 ChildProcess 句柄、两道闸都没吭声；另两条只靠铁律 0 留着的旧正则捡漏、
    //    AST 判据一条违例都不报（把载荷里的字面 `kill` 换成 `disconnect` 就双绿）。 ──
    // ① ForOf：循环变量不是「声明出来的名字」时，上一版既不绑也不 walk（当年 0xC0000409 的原形原样回潮）
    ['Q1 for (obj.x of arr(children))（成员表达式当循环变量）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const ox = {}; for (ox.x of arr(children)) { } ox.x.unref();'],
    ['Q2 for ([a] of arr(children))（数组模式·无声明符）', 'let qa; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } for ([qa] of arr(children)) { } qa.kill();'],
    ['Q3 for ({ y: o.w } of arr(children))（对象模式·无声明符）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const ow = {}; for ({ y: ow.w } of arr(children)) { } ow.w.disconnect();'],
    ['Q4 for-of 绑定模式里的默认值（[q = h.unref()]）', 'let qh; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); qh = c; } catch {} } for (const [q = qh.unref()] of arr(children)) { void q; }'],
    ['Q5 for-of 循环变量里的下标本身就碰了句柄（o[<句柄>.stdin]）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const o4 = {}; for (o4[children[0].stdin] of arr(roots)) { }'],
    // ② 绑定模式里的**计算键**：方括号里那句是真会跑的表达式，句柄从这条缝里被碰
    ['Q6 对象绑定模式的计算键 const { [c.disconnect()]: z } = {}', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const { [c.disconnect()]: z } = {}; void z; } catch {} }'],
    ['Q7 形参绑定模式的计算键 function g({ [c.disconnect()]: z }) {…}', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); function qg({ [c.disconnect()]: z }) { return z; } qg({}); } catch {} }'],
    ['Q8 for-of 绑定模式里的计算键 for (const { [c.unref()]: z } of [{}])', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); for (const { [c.unref()]: z } of [{}]) { void z; } } catch {} }'],
    // ③ COLLECTION 当实参传出去：与句柄被交出去是同一件事（那个函数在里面拿到的就是句柄）
    ['Q9 nuke(children)（整包集合交给量具跟不进去的函数）', 'const qn = (xs) => { for (const z of xs) z.kill(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } qn(children);'],
    ['Q10 nuke(...arr(children))（集合展开成实参）', 'const qn2 = (...xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } qn2(...arr(children));'],
    ['Q11 nuke({ kids: children })（集合裹进对象字面量）', 'const qn3 = (o) => { for (const z of arr(o.kids)) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } qn3({ kids: children });'],
    ['Q12 Array.prototype.forEach.call(children, cb)（从原型上借遍历方法·集合退位成实参）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } Array.prototype.forEach.call(children, (z) => { z.kill(); });'],
    ['Q13 new Reaper(children)（集合交给构造器）', 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } new Reaper(children);'],
    ["Q14 new Function('kids','…')(children)（运行期造出来的函数）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } new Function('kids', 'for (const z of kids) z.kill();')(children);"],
    ['Q15 nuke(children ?? [])（集合经 ?? 兜底后当实参）', 'const qn4 = (xs) => { for (const z of arr(xs)) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } qn4(children ?? []);'],
    ['Q16 Reflect.apply(nuke, null, [children])（集合裹进数组）', 'const qn5 = (xs) => { for (const z of arr(xs)) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } Reflect.apply(qn5, null, [children]);'],
    // ④ 审计面入口：`process.on` 的等价写法，上一版整片看不见（既不判红也不进 bad）
    ["Q17 process['on']('exit', 坏钩子)（下标形式注册）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } process['on']('exit', () => { for (const q of arr(children)) { q.unref(); } });"],
    ["Q18 globalThis.process.on('exit', 坏钩子)（限定名写 process）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } globalThis.process.on('exit', () => { for (const q of arr(children)) { q.disconnect(); } });"],
    ["Q19 globalThis['process'].on('exit', 坏钩子)（宿主也用下标写）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } globalThis['process'].on('exit', () => { for (const q of arr(children)) { q.unref(); } });"],
    ["Q20 process.on(...['exit', 坏钩子])（注册实参展开写）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } process.on(...['exit', () => { for (const q of arr(children)) { q.stdin.destroy(); } }]);"],
    ["Q21 const p = process; p.on('exit', 坏钩子)（别名）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const qp = process; qp.on('exit', () => { for (const q of arr(children)) { q.unref(); } });"],
    ["Q22 const p1 = process; const p2 = p1; p2.on(…)（别名的别名·钉别名收集走到不动点）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const qp1 = process; const qp2 = qp1; qp2.on('exit', () => { for (const q of arr(children)) { q.unref(); } });"],
    ["Q23 process['o' + 'n']('exit', 坏钩子)（方法名拼出来·判不出就不许放行）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } process['o' + 'n']('exit', () => { for (const q of arr(children)) { q.unref(); } });"],
    ["Q24 process.on('ex' + 'it', 坏钩子)（事件名拼出来·判不出就不许放行）", "for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } process.on('ex' + 'it', () => { for (const q of arr(children)) { q.unref(); } });"],
    // ── Z 组：2026-09-08 第五轮返工**收工前自查**打出来的（8 种邻居形态里 3 种穿过去，2 种在这里堵掉）。
    //    病灶是上面第 ⑨ 条白名单的**理由本身**：放行 COLLECTION 当实参的说法是「返回值当场被接着用、
    //    那个值随后继续带着集合污点受审」——可返回值存进一个**从此再没人读**的名字时，那句话是假的，
    //    这次调用就只剩副作用。两条离判红的 `qn(children)`（Q9）只差一个 `const dead = ` / `z = `。
    //    改前逐条注进真的 _smoke-teardown.mjs 端到端跑过：闸 exit 0（行为测试倒是红了，
    //    ——这两条不是「双绿」，如实写）。
    ['Z1 const dead = nuke(children)（存进一个从此再没人读的名字）', 'const zq = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const dead = zq(children); void 0;'],
    ['Z2 let z; z = nuke(children)（赋给一个从此再没人读的名字）', 'const zq2 = (xs) => { for (const z of xs) z.unref(); }; let zz; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } zz = zq2(children);'],
    // ── T 组：2026-09-08 **第五轮返工·对抗式复核第 5 棒**打出来的。两处病根（下面提到的
    //    `readNames` / `isJudgedRead` / `declaredCount` 这一套**已在 2026-09-09 收官轮整套删掉**，
    //    这段留作病史；T1..T11 今天照样判红，红在「污点值当实参传出去一律违例」那条上）：
    //    ① 第五轮那条新白名单 `readNames` 是按**标识符文本**判「那个名字后面被读到没有」——不分绑定、
    //       也不管读的位置是不是真会被审，于是 Z1 离「打回原形」只差一行（T1/T2/T6/T7/T8）；
    //    ② `walk` 只把 CallExpression / NewExpression 分发给 checkCall，**标签模板**
    //       （`TaggedTemplateExpression`，根在 `.tag` 上、没有 `.expression`）整条不审，
    //       而标签函数拿到的是真 ChildProcess 句柄（T3/T4）。
    //    T1..T8 改判据前**逐条实测放行**（`auditExitHook` violations=0，其中 T4 是端到端注进真的
    //    _smoke-teardown.mjs 跑闸 exit 0），改后条条红。 ──
    ['T1 同名遮蔽·形参（const dead = nuke(children); const f = (dead) => dead）',
      'const tq = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const dead = tq(children); const f = (dead) => dead; void f;'],
    ['T2 同名遮蔽·块级声明（{ const dead = 1; void dead; }）',
      'const tq2 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const dead2 = tq2(children); { const dead2 = 1; if (dead2) { void 0; } }'],
    ['T3 标签模板把整包集合交出去（tag`${children}`）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } tq3`${children}`;'],
    ['T4 标签模板把**真句柄**交出去（tag`${c}`·当年 0xC0000409 的原形换个写法）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); tq4`${c}`; } catch {} }'],
    ['T5 void nuke(children)[0]（下标取一下冒充「返回值被接着用」）',
      'const tq5 = (xs) => xs; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } void tq5(children)[0];'],
    ['T6 const dead = nuke(children); void dead;（读了个寂寞）',
      'const tq6 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const dead6 = tq6(children); void dead6;'],
    ['T7 const dead = nuke(children); dead;（光秃秃一句表达式语句）',
      'const tq7 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const dead7 = tq7(children); dead7;'],
    ['T8 const dead = nuke(children); typeof dead;（typeof 同样不让它继续受审）',
      'const tq8 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const dead8 = tq8(children); void typeof dead8;'],
    // T9/T10：第 5 棒**收窄之后自己又走了一遍闸**（「拆了会红」不等于「挡得住」）打出来的两条——
    // 名字**确实被读到了**、白名单**确实满足了**，可读的那个位置谁也不审，那次调用还是纯副作用。
    // 于是「读到没有」从「排除几种没用的读法」改成了**显式白名单**「谁会审它」（isJudgedRead）。
    ['T9 const dead = nuke(children); if (dead) {…}（读在条件里·没有任何规则去审它）',
      'const tq9 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const dead9 = tq9(children); if (dead9) { void 0; }'],
    ['T10 const dead = nuke(children); const other = dead;（转手给另一个从此没人读的名字）',
      'const tqa = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const deada = tqa(children); const othera = deada; void 0;'],
    // T11：同名遮蔽 + 被遮蔽的那个名字读在**会被审的位置**上——这是 T1/T2 收窄成 isJudgedRead 之后
    //      唯一还能逼红 `declaredCount` 那一关的形态（少了它那一关就是零覆盖，实测把它关掉全绿）。
    //      外层 `dead` 从此没人读，读到的是**形参**那个 dead，两条绑定毫无关系。
    ['T11 同名遮蔽·被遮的那个名字读在会被审的位置（const f = (dead) => dead.length）',
      'const tqb = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const deadb = tqb(children); const fb = (deadb) => deadb.length; if (fb([1])) { void 0; }'],
    // ── U 组：2026-09-08 第六轮返工 · **家族扫描**打出来的（下面提到的 `resultReceipt` / `collectReads`
    //    的 live **已在 2026-09-09 收官轮整套删掉**，这段留作病史；U1..U21 今天照样判红）。
    //    这一轮不再只堵「复核打进来的那一条」，
    //    而是把它所属的**那一类入口**逐个真造样本跑一遍（夹具与逐条结果见本轮报告）：
    //    ▎家族 A「这次调用的返回值怎么接」——44 种接法，改前 8 种放行、全在**解构声明**这一支
    //      （U1..U5）。病根：上一版把这件事拆在 `resultIsUsed` 与 `storedName` 两处判，两处又都只认
    //      「落脚点是个标识符」，`const [] = qn(children)`（连名字都没绑的纯副作用调用）从中间穿过去。
    //      本轮合并成一处 `resultReceipt`，默认拒绝那一侧接住整族。
    //    ▎家族 C「那个名字在哪儿被读到才算继续受审」——32 种读法，改前 9 种放行、全在**可达性**上
    //      （U6..U19）：位置在白名单里、可那段代码永远不会执行。本轮 collectReads 加 `live`。
    //    U1..U19 改判据前**逐条实测放行**（`auditExitHook` violations=0），改后条条红。 ──
    ['U1 const [] = nuke(children)（空数组解构·连名字都没绑的纯副作用调用）',
      'const uq = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const [] = uq(children); void 0;'],
    ['U2 const [d] = nuke(children)（数组解构·具名）',
      'const uq2 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const [ud2] = uq2(children); void 0;'],
    ['U3 const { a: d } = nuke(children)（对象解构·重命名）',
      'const uq3 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const { a: ud3 } = uq3(children); void 0;'],
    ['U4 const [d, ...r] = nuke(children)（数组解构·带 rest）',
      'const uq4 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const [ud4, ...ur4] = uq4(children); void 0;'],
    ['U5 const { ...r } = nuke(children)（对象解构·纯 rest）',
      'const uq5 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const { ...ur5 } = uq5(children); void 0;'],
    ['U6 读在一个从头到尾没人调的箭头函数体里',
      'const uq6 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const ud6 = uq6(children); const ug6 = () => ud6.length; void 0;'],
    ['U7 读在一个从头到尾没人调的函数声明体里',
      'const uq7 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const ud7 = uq7(children); function ug7() { return ud7.length; } void 0;'],
    ['U8 读在一个从头到尾没人调的函数表达式体里',
      'const uq8 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const ud8 = uq8(children); const ug8 = function () { return ud8.length; }; void 0;'],
    ['U9 读在 if (0) 死代码里（数字字面量恒假）',
      'const uq9 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const ud9 = uq9(children); if (0) { void ud9.length; }'],
    ['U10 读在 if (1) 的 else 死枝里（数字字面量恒真）',
      'const uqa = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const uda = uqa(children); if (1) { void 0; } else { void uda.length; }'],
    ['U11 读在 if (false) 死代码里',
      'const uqb = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udb = uqb(children); if (false) { void udb.length; }'],
    ['U12 读在 if (true) 的 else 死枝里',
      'const uqc = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udc = uqc(children); if (true) { void 0; } else { void udc.length; }'],
    ["U13 读在 if ('') 死代码里（空串恒假）",
      "const uqd = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udd = uqd(children); if ('') { void udd.length; }"],
    ["U14 读在 if ('x') 的 else 死枝里（非空串恒真）",
      "const uqe = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const ude = uqe(children); if ('x') { void 0; } else { void ude.length; }"],
    ['U15 读在 if (``) 死代码里（无替换模板串也是字面量）',
      'const uqf = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udf = uqf(children); if (``) { void udf.length; }'],
    ['U16 读在 if (null) 死代码里',
      'const uqg = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udg = uqg(children); if (null) { void udg.length; }'],
    ['U17 读在 if ((0)) 死代码里（判别式外面裹一层括号）',
      'const uqh = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udh = uqh(children); if ((0)) { void udh.length; }'],
    ['U18 读在 while (false) 死代码里',
      'const uqi = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udi = uqi(children); while (false) { void udi.length; }'],
    ['U19 读在 for (;false;) 死代码里',
      'const uqj = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udj = uqj(children); for (;false;) { void udj.length; }'],
    ['U20 读在三元的恒假真枝里（0 ? <读> : 1）',
      'const uqk = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udk = uqk(children); void (0 ? udk.length : 1);'],
    ['U21 读在三元的恒真假枝里（1 ? 1 : <读>）',
      'const uql = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const udl = uql(children); void (1 ? 1 : udl.length);'],
    // ── W 组：2026-09-09 **收官轮**。上一版放行「集合当实参」的条件是「这次调用的返回值落在一个随后
    //    继续受审的地方」——那是**按形状猜**：判据认不出的形状一律落进「算它被读到了」＝放行。
    //    复核第 9 轮从这条缝里又挖出 20 条静默（`switch (0)` 的死 case、`0 && x`、`if (0n)`、
    //    `let g; g = () => d.length`、对象方法/getter/类方法/数组元素里的函数体、具名函数与类表达式的
    //    名字遮蔽……），而它们与已堵上的形状常常只差一个 token。本轮不再一族一族补：整条「按形状放行」
    //    的路拆掉——**污点值当实参传出去一律违例**，唯一放行口是逐字签过字的归一化辅助
    //    （`SIGNED_COLL_HELPERS`）。W1..W8 是那 20 条里各取一条代表（五种机制各一，外加两条上一版
    //    **明写着放行**的接法），它们不是各自补的判据，是同一条规则顺手接住的，留作回归样本。 ──
    ['W1 switch (0) 的死 case 里读一下冒充「用过了」',
      'const wq1 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const wd1 = wq1(children); switch (0) { case 1: void wd1.length; }'],
    ['W2 短路死枝 0 && <读>（离 U20 的 `0 ? <读> : 1` 只差一个 token）',
      'const wq2 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const wd2 = wq2(children); void (0 && wd2.length);'],
    ['W3 if (0n)（写死的字面量·上一版 staticTruth 认不出）',
      'const wq3 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const wd3 = wq3(children); if (0n) { void wd3.length; }'],
    ['W4 let g; g = () => <读>（离 U6 的 `const g = () => <读>` 只差「声明→赋值式」）',
      'const wq4 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const wd4 = wq4(children); let wg4; wg4 = () => wd4.length;'],
    ['W5 读在没人用的对象方法体里（{ m() { … } }）',
      'const wq5 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const wd5 = wq5(children); const wo5 = { m() { return wd5.length; } };'],
    ['W6 具名函数表达式的名字遮蔽（内层同名绑定冒充外层被读到）',
      'const wq6 = (xs) => { for (const z of xs) z.unref(); }; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } const wd6 = wq6(children); const wf6 = function wd6() { void wd6.length; }; wf6();'],
    ['W7 for-of 的遍历源就是那次未签字的调用（上一版按「当遍历源」明写着放行）',
      'const wq7 = (xs) => xs; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } for (const q of wq7(children)) { void q; }'],
    ['W8 qn(children).length（上一版按「接着读 .length」明写着放行·与 arr 在 AST 上一模一样）',
      'const wq8 = (xs) => xs; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } if (wq8(children).length > 0) { void 0; }'],
    // ── V 组：2026-09-09 收官轮**新钉的三条规则**各自的反例（审计面 / 污点源 / 签字表）。
    //    审计面那几条（注册方法名、注册方法被当值取走）挂在**模块级**、见下面的 corpusY——
    //    写在钩子体里的话，那个回调闭包本身就带着集合污点、会先被「当实参传出去」那条报掉，
    //    逼不出被测的那一条（实测过：写在体里 H1/H2/H3 三条变异照样全绿）。 ──
    ['V8 标签模板把集合交给未签字的标签函数（上一轮这条是正向对照 ㉔、按「被读到了」放行）',
      'const vk8 = arr(children); for (const c of vt8`${vk8}`) { try { if (c.pid) process.kill(c.pid); } catch {} }'],
    ['V9 把句柄写给钩子体外的名字（模块级 let stash）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); vstash = c; } catch {} }'],
    ['V10 for-of 的循环变量是钩子体外的名字（模块级 let cursor）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } for (vcur of arr(children)) { void 0; }'],
    ['V11 拿**具名函数表达式的名字**当落脚点（那个名字在函数体外其实是个全局，句柄照样出了钩子体）',
      'const vf11 = function vslot() { return 0; }; void vf11; for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); vslot = c; } catch {} }'],
    // ── Y 组·钩子体那一半（2026-09-09 **收官接力轮**自查打出来的四条静默）：都是「**不带括号的调用**」
    //    ——写法上看不见 `(`，实际却在污点值上调了一个方法，于是「以污点值为 receiver 的调用一律违例」
    //    那条对它们从不执行。改判据前逐条实测 `auditExitHook(...) === []`（跑手 <scratchpad>/p9end/probe.mts）。 ──
    ['Y10 把**句柄**当 for…of 的遍历源（调的是 c[Symbol.iterator]()）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); for (const y of c) { void y; } } catch {} }'],
    ['Y11 把**句柄**展开进数组字面量（[...c] 同样调 Symbol.iterator，且 z 从此没人读）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const z = [...c]; void 0; } catch {} }'],
    ['Y12 把**句柄**当 for…in 的枚举源（量具认不出随后拿这些键做什么）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); for (const k in c) { void k; } } catch {} }'],
    ['Y13 装饰器 @c class K {}（＝ c(K) 一次调用，既不是 Call 也不是 New，分发表两个都不命中）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); @c class Ky {} void 0; } catch {} }'],
    // ── Y14..Y16：**消费位签字表**（walk 里的 checkConsumption）自己的语料。上面 Y10..Y13 是「一族一族补」
    //    补出来的四条；补完立刻发现外面还排着一队（计算键、类字段、`instanceof` 右边、`yield`、`await`…），
    //    于是把这件事翻成「污点值只许出现在签过字的消费位上，落在表外一律判红」。这三条是表外位置的代表，
    //    改判据前逐条实测放行。 ──
    ['Y14 { [c]: 1 } 的**计算键**（拿句柄当键名 ⇒ 隐式 toPrimitive）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); const oy = { [c]: 1 }; void oy; } catch {} }'],
    ['Y15 class K { f = c }（类字段初始化器·句柄被封进一个量具跟不住的对象）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); class Kf { f = c; } void Kf; } catch {} }'],
    ['Y16 1 instanceof c（会去调 c[Symbol.hasInstance]·BinaryExpression 整类签过字，这一支从签字里挖掉）',
      'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); if (1 instanceof c) { void 0; } } catch {} }'],
  ];
  // ── corpusY：挂在**模块级**（钩子体外）的反例。审计面那一族只能这么造。 ──
  const corpusY: Array<[string, string]> = [
    ["V1 process.once('exit', 坏钩子)（同一个事件同一处风险，上一版当射程外放行）",
      "process.once('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ["V2 process.addListener('exit', 坏钩子)",
      "process.addListener('exit', () => { for (const c of arr(children)) { c.unref(); } });"],
    ["V3 process.prependListener('exit', 坏钩子)",
      "process.prependListener('exit', () => { for (const c of arr(children)) { c.disconnect(); } });"],
    ["V4 process.prependOnceListener('exit', 坏钩子)",
      "process.prependOnceListener('exit', () => { for (const c of arr(children)) { c.unref(); } });"],
    ["V5 process.on.call(process, 'exit', 坏钩子)（注册方法被当值取下来）",
      "process.on.call(process, 'exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ['V6 const reg = process.once;（注册方法存进名字·量具跟不出它随后被谁调）',
      'const vreg = process.once; void vreg;'],
    ["V7 process.subscribeExit('exit', 坏钩子)（量具不认识的方法名 + 'exit' 字面量 + 就地函数）",
      "process.subscribeExit('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    // ── Y 组·审计面那一半（2026-09-09 **收官接力轮**自查打出来的九条静默，最重的一族）。
    //    上一版的审计面只从**调用点**认钩子（`process.<注册方法>('exit', …)`），于是「先把 process 搬到
    //    别处、再在那儿挂钩子」这一整族**整片看不见**——不是判红也不是放行，是钩子体压根没进审计。
    //    改判据前逐条实测 `auditExitHook(...) === []`（跑手 <scratchpad>/p9end/probe.mts），
    //    九条的钩子体里都在对句柄调 `.kill()`，一声不吭。今天由 checkProcessEscapes 一条规则整族接住
    //    （Y1/Y3 是被 collectProcessAliases 认出来、随后按正常钩子审出来的红）。 ──
    ['Y1 let p; p = process; p.on(…)（**赋值式**别名·上一版的别名收集只认变量声明）',
      "let yp1; yp1 = process; yp1.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ['Y2 const { on } = process; on(…)（把注册方法**解构**出来）',
      "const { on: yon2 } = process; yon2('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ["Y3 import p from 'node:process'; p.on(…)（从模块里拿 process·上一版只认全局名 process）",
      "import yp3 from 'node:process';\nyp3.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ['Y4 const p = process ?? globalThis.process（初始化器不是裸 process ⇒ 别名收集不认）',
      "const yp4 = process ?? globalThis.process; yp4.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ['Y5 const [p] = [process]（先塞进数组再解构出来）',
      "const [yp5] = [process]; yp5.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ['Y6 const p = (0, process)（逗号表达式包一层·与 R1 同一种障眼法）',
      "const yp6 = (0, process); yp6.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ['Y7 const o = { p: process }; o.p.on(…)（裹进对象字面量）',
      "const yp7 = { p: process }; yp7.p.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ["Y8 Reflect.get(process, 'on')(…)（把注册方法反射取走·process 当实参）",
      "Reflect.get(process, 'on')('exit', () => { for (const c of arr(children)) { c.kill(); } });"],
    ["Y9 await import('node:process')（运行期把模块取进来·量具跟不出它绑到哪个名字）",
      "export async function yboot() { const yp9 = await import('node:process'); yp9.on('exit', () => { for (const c of arr(children)) { c.kill(); } }); }"],
  ];
  // ── X 组（2026-09-09 收官轮）：光靠钩子体拼不出来的反例——**污点源**与**签字表**这两条新规则的样本
  //    都得动模块外壳（多一个形参 / 多一条模块级声明 / 换掉 arr 的实现），所以单列一张表走 mkModule 的旋钮。 ──
  const corpusX: Array<[string, string, Parameters<typeof mkModule>[1]]> = [
    ['X1 钩子多收一个形参 procs、在钩子体里对它取出来的句柄下手（上一版污点源只认名字里含 children，整份零违例）',
      GOOD + ' for (const z of procs) { z.kill(); }', { params: 'children, roots, procs' }],
    ['X2 形参改名 kids（上一版靠「认不出遍历形状」兜底判红，收官轮起是真的认出它带污点）',
      'for (const c of arr(kids)) { try { if (c.pid) process.kill(c.pid); c.kill(); } catch {} }', { params: 'kids, roots' }],
    ['X3 句柄集合藏在模块级 const stash 里（钩子体外的声明，量具看不见它的值）',
      GOOD + ' for (const z of stash) { z.kill(); }', { pre: 'const stash = [];' }],
    ['X4 签字表对不上：arr 的实现被换成会碰句柄的那种',
      GOOD, { arrImpl: '{ for (const z of x) z.kill(); return x; }' }],
    ['X5 拿钩子体里同名的本地 arr 冒充签过字的那个',
      GOOD + ' { const arr = (x) => { for (const z of x) z.kill(); return x; }; for (const q of arr(children)) { void q; } }', {}],
    // ns 刻意声明在**钩子体里**（它自己是干净的）：这样这条红只可能来自「签字表只认裸标识符」那一支。
    // 写成模块级 `const ns = { arr }` 的话，ns 自己先带上外来值污点、会被「对污点值调方法」那条先报掉，
    // 逼不出被测的这一支（实测过）。
    ['X6 ns.arr(children)（签字表只认裸标识符，成员路径不算）',
      GOOD + ' const ns = { arr }; for (const q of ns.arr(children)) { void q; }', {}],
    ['X8 名字启发式那一支：钩子体里出现一个哪儿都没声明过、名字却含 children 的自由名',
      'for (const c of arr(kids)) { try { if (c.pid) process.kill(c.pid); } catch {} } children.forEach((z) => { z.kill(); });',
      { params: 'kids, roots' }],
    ['X7 (0, arr)(children)（同上·逗号表达式包一层就不是裸标识符了）',
      GOOD + ' for (const q of (0, arr)(children)) { void q; }', {}],
  ];
  const missed = [
    ...corpus.filter(([, body]) => auditExitHook(mkModule(body)).length === 0).map(([id]) => id),
    ...corpusX.filter(([, body, o]) => auditExitHook(mkModule(body, o)).length === 0).map(([id]) => id),
    ...corpusY.filter(([, extra]) => auditExitHook(mkModule(GOOD) + '\n' + extra + '\n').length === 0).map(([id]) => id),
  ];
  assert.deepEqual(missed, [], '这些写法被放行了（改闸前的白名单正则就是这么漏的）：' + missed.join('；'));
  // ── 收官轮新增的四个正向对照（㉕..㉘）：新钉的三条规则**不许假红**的那一面。 ──
  // ㉕ 退出钩子**自己的形参**（Node 在 'exit' 上传的退出码）不是污点源——它不是调用方递进来的句柄。
  //    污点源那一段要是把「钩子自己的形参」也算进去，这条当场假红。
  //    `String(code)` 那一句是必须的：把它去掉，这条对「钩子形参算不算外来值」就没有分辨力了
  //    （`void code` 不把值交出去，谁也不会报它）。带上它之后——形参要是被算成外来污点源，
  //    这一句当场变成「把污点值当实参交给 String(…)」＝假红。
  assert.deepEqual(auditExitHook(mkModule('void String(code); ' + GOOD, { hookArgs: 'code' })), [],
    "退出钩子自己的形参（'exit' 事件传进来的退出码）必须按干净算");
  // ㉖ 签字表里 `roots` 那一条：临时目录名单被 rmSync 用掉、读它的 .length，都必须放行。
  //    把 roots 从 SIGNED_CLEAN_NAMES 里拿掉，共用件自己那句 `rmSync(r, …)` 当场假红。
  assert.deepEqual(auditExitHook(mkModule('if (arr(roots).length >= 0) { ' + GOOD + ' }')), [],
    '签过字的 roots（临时目录名单）当实参、读 .length，都必须放行');
  // ㉗ 模块级多几条与钩子无关的声明（没在钩子体里被引用），不该把谁染上污点。
  //    **如实说清它的分辨力**：我原来想让它钉住「只染钩子体里真引用到的名字」那一支，
  //    实测**钉不住**——把 `fromOutside` 里的名字一律染上污点，这条照样绿（那几个名字压根没被读到，
  //    染了也没人查）。今天能让它假红的只有「签字表整条失效」那一类会把每条对照一起打红的变异。
  //    它是一条**弱对照**：只保「多几条模块级声明不会凭空造出违例」，不假装它钉住了某一支。
  assert.deepEqual(auditExitHook(mkModule(GOOD, { pre: 'const POOL = [];\nlet cursor = 0;\nfunction spare(x) { return x; }' })), [],
    '模块级那些钩子体里压根没引用的声明，不该被算成污点源');
  // ㉘ 哪儿都没声明过的裸名字（`Object` / `Reflect` / 全局对象上的东西）按干净算——
  //    它们不可能是调用方递进来的句柄。这一条写在头注事实清单里，钉成断言免得后人以为它也被染了污点。
  //    **实测**：把污点源那一段的 `fromOutside.has(n.text)` 去掉（自由名字一律染污点），这条当场假红；
  //    如实说明——同一条变异也让 GOOD 与其余每一条正向对照一起假红，所以它不是唯一钉住这一支的对照。
  assert.deepEqual(auditExitHook(mkModule(GOOD + ' if (Object.keys(opts).length) { void Reflect.ownKeys(opts); }')), [],
    '未声明的裸名字（全局对象上的东西）必须按干净算');
  // 正向对照：与真实现同形的钩子体必须放行——不然这条闸只是「怎么都红」，同样没在判事。
  assert.deepEqual(auditExitHook(mkModule(GOOD)), [], '正确写法必须放行');
  // 第二个正向对照：不用 for-of、直接按下标取的写法也必须放行（它同样只读 pid、只按 pid 发信号）。
  // 有它，「集合下标＝遍历取元素」那条规则才有人守——没有它，把那条关掉整套语料照样全红。
  assert.deepEqual(auditExitHook(mkModule('if (children[0] && children[0].pid) process.kill(children[0].pid);')), [],
    '按下标取子进程、只读 pid 再发信号，是正确写法，必须放行');
  // 第三个正向对照（2026-09-08 第四轮补）：只读 pid、只按 pid 发信号，中间夹着括号 / `!` / `as`
  // 这类**类型层噪音**也必须放行——unwrap 那两行（剥 Paren/NonNull、剥 As/Satisfies）要是失灵，
  // isPidRead 就认不出「按 pid 发的信号」，这条当场假红（关掉任一行实测都红在「没有 process.kill」上）。
  assert.deepEqual(auditExitHook(mkModule('for (const c of arr(children)) { try { if ((c).pid) process.kill(((c.pid!) as number)); } catch {} }')), [],
    '只读 pid、按 pid 发信号，中间夹着括号/非空断言/类型断言，仍是正确写法，必须放行');
  // 同一条的 `satisfies` 版（2026-09-08 第四轮补）：unwrap 里 `as` 与 `satisfies` 是并排的两支，
  // 只写 `as` 那一版的话，`satisfies` 这一支零覆盖（变异实测：去掉它照样全绿）。
  assert.deepEqual(auditExitHook(mkModule('for (const c of arr(children)) { try { if (c.pid) process.kill((c.pid satisfies number)); } catch {} }')), [],
    '只读 pid、按 pid 发信号，中间夹着 satisfies，同样必须放行');
  // 第四个正向对照：**审计面就只有 `process.on('exit', …)` 这一种挂法**——这是写在头注里、
  // 被承认的射程，不是偷偷放行。同一份文件里另写一个 `process.on('beforeExit', …)` 去碰句柄，
  // 本闸看不见（`isExitLiteral` 只认字面 'exit'）。把这件事钉成一条断言，免得下一个人以为它管得住。
  assert.deepEqual(auditExitHook(mkModule(GOOD) + "\nprocess.on('beforeExit', () => { for (const c of arr(children)) { c.kill(); } });\n"), [],
    "审计面只有 process.on('exit')：beforeExit 里碰句柄本闸看不见（已知射程，见头注「已知认不出」）");
  // 第五个正向对照：钩子体里读**干净对象**的属性、按干净下标取元素、以及写一个键名恰好叫 children
  // 的普通对象，三样都必须放行。它钉的是三条「凭什么算干净」的白名单——
  //   · receiver 干净 ⇒ 读出来的东西干净（改成恒判句柄，这条当场假红）；
  //   · `x[i]` 只有在 x 带污点时才算取出句柄（改成恒判句柄，同样假红）；
  //   · 兜底扫子节点时**名字位**的标识符要跳过（不跳，`{ children: 1 }` 的键名会被名字启发式当成集合）。
  assert.deepEqual(auditExitHook(mkModule(
    'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } '
    + 'const meta = { children: 1 }; if (meta.children) { rmSync(opts.roots[0], { recursive: true, force: true }); }',
  )), [], '读干净对象的属性 / 按干净下标取元素 / 键名叫 children 的普通对象，都必须放行');
  // ── 第六到第九个正向对照（2026-09-08 第四轮按 git diff 机械清点决策点时补的）：
  //    这四条各自钉住一批「关掉照样全绿」的零覆盖分支，钉的都是**不许假红**那一面。 ──
  // ⑥ 审计面认的是「**process 上**的事件注册」——**别的对象**上的 on 一概不看（`bus.on` / `hub.bus.on`；
  //    共用件自己的 `c.once('exit', fin)` 也靠这一条放行）。钉成断言之后，isProcessRef 那条链上的三支
  //    才有人守（去掉「receiver 要叫 process」「receiver 要是个标识符」「宿主要在 GLOBAL_HOSTS 里」任一支，
  //    这条当场假红）。
  //    **2026-09-09 收官轮改口**：上一版这条把 `process.once('exit', …)` 也钉成「必须放行」，理由写的是
  //    「射程只有 process.on」——可 `once('exit')` 与 `on('exit')` 是**同一个事件、同一处风险**，
  //    那不是射程、是漏。现在注册面按 Node 的 EventEmitter 注册 API 全集认
  //    （on / once / addListener / prependListener / prependOnceListener，语料 V1..V4）。
  assert.deepEqual(auditExitHook(mkModule(GOOD)
    + "\nbus.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"
    + "\nhub.bus.on('exit', () => { for (const c of arr(children)) { c.kill(); } });"
    + "\nconst emitter = { once: (e, f) => f };"
    + "\nemitter.once('exit', () => { for (const c of arr(children)) { c.kill(); } });\n"), [],
    "审计面只有 process 上的注册：别的对象上的 on / a.b.on / 别的对象上的 once 都看不见（已知射程，见头注事实清单）");
  // ⑦ 钩子体写成 `function () { … }`（不是箭头）同样得跟得进去。
  assert.deepEqual(auditExitHook([
    "import { rmSync } from 'node:fs';",
    'const arr = (x) => (Array.isArray(x) ? x : [x]).filter(Boolean);',
    'export function registerSmokeCleanup(children, roots) {',
    "  process.on('exit', function () {",
    `    ${GOOD}`,
    '    for (const r of arr(roots)) { try { rmSync(r, { recursive: true, force: true }); } catch {} }',
    '  });',
    '}',
  ].join('\n')), [], '钩子体写成 function(){} 也要跟得进去（只认箭头就等于对这种写法整份放行）');
  // ⑧ 一份「干净但花样多」的钩子体必须放行：读集合的 `.length`、按下标取元素、解构出放行属性 `.pid`、
  //    嵌套箭头里有 `return <干净值>`、还有一句 `throw new Error(…)`。
  //    它钉的是四条「凭什么算干净」的白名单：集合只放行 `.length`、句柄只放行那四个属性名（解构侧同样）、
  //    return/throw 只在**表达式带污点**时才判。任一条被放宽成「一律判」，这条当场假红。
  assert.deepEqual(auditExitHook(mkModule(
    'for (let i = 0; i < children.length; i++) { const c = children[i]; if (c.pid) process.kill(c.pid); const { pid: p0 } = c; void p0; } '
    + "if (arr(roots).filter((r) => { return !!r; }).length === 0) { throw new Error('没有临时目录要清'); }",
  )), [], '读 .length / 下标取元素 / 解构出 .pid / 嵌套箭头里 return 干净值 / throw 干净值，都必须放行');
  // ⑨ 反过来：无替换模板串写的 `process.on(`exit`, …)` 也是真钩子，混在正经钩子后面照样得被审。
  //    （isExitLiteral 少认这一种，等于给「换个引号写法」开一条整份放行的路。）
  assert.ok(auditExitHook(mkModule(GOOD)
    + '\nprocess.on(`exit`, () => { for (const c of arr(children)) { c.kill(); } });\n').length > 0,
    '用反引号写的 process.on(`exit`, …) 同样是退出钩子，里面碰句柄必须判红');
  // ── 第十到第十二个正向对照（2026-09-08 第五轮返工补）：这一轮把三处「提前放行」收窄成了默认拒绝，
  //    下面三条钉的是**收窄之后剩下的那几条显式白名单**，一条也不许再往回收（收了当场假红）。 ──
  // ⑩ **归一化写法**：集合交给**签过字的**归一化辅助（`arr`），必须放行——`for (const c of arr(children))`
  //    就是真实现自己的写法。交给别的函数一律判红（Q9..Q16、W7/W8）。
  //    **2026-09-09 收官轮改口**：上一版这条的理由写的是「返回值当场被接着用（当遍历源 / 读属性 /
  //    存进名字 / 赋给名字）」，`resultIsUsed`/`resultReceipt` 那一套已经连同可达性分析一起删掉了——
  //    今天决定放行的**只有 callee 是不是签过字**，跟返回值怎么接毫无关系。
  //    **实测**（跑手直接量每条对照的红绿，不靠断言顺序）：把签字表的实现比对改成恒不匹配、
  //    把 `SIGNED_CLEAN_NAMES` 拿掉、或把 `COLL_SAFE_READS` 里的 `length` 拿掉，这条都当场假红。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids = arr(children); let kids2; kids2 = arr(children); '
    + 'for (const c of (arr(children))) { try { if (c.pid) process.kill(c.pid); } catch {} } '
    + 'if (arr(children).length > 0 && kids.length === kids2.length && children[0].pid) { void children[0].exitCode; }',
  )), [], '归一化写法（集合交出去、返回值当场接着用：当遍历源/读 .length/存进名字/赋给名字）必须放行');
  // ⑪ **遍历源不带污点时，循环变量写成什么形状都不判**：`for (holder.r of arr(roots))` 里流不出句柄。
  //    ForOf 那条新的默认拒绝要是写成「循环变量不是声明名就一律判」，这条当场假红。
  assert.deepEqual(auditExitHook(mkModule(
    'const holder = {}; for (holder.r of arr(roots)) { rmSync(holder.r, { recursive: true, force: true }); } '
    + 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '遍历的是干净集合时，循环变量写成成员表达式也必须放行（污点流不出来）');
  // ⑫ **审计面入口收窄之后的射程**：`process` 上的**别的**成员（`process.once`）、事件名**可判定**且不是
  //    exit（含下标写法 `process['on']('beforeExit', …)`）、以及别的对象上的 on，三样都必须照旧放行。
  //    这是头注写明的射程，不是偷偷漏掉：判不出来的写法（Q23/Q24）才判红。
  //    **2026-09-09 收官轮改口**：`once('exit')` 已经收进注册面（见 ⑥ 与语料 V1），这里换成
  //    `globalThis.process.once('beforeExit', …)` ——注册方法认得出、事件名也认得出、就是不在射程内。
  assert.deepEqual(auditExitHook(mkModule(GOOD)
    + "\nprocess['on']('beforeExit', () => { for (const c of arr(children)) { c.kill(); } });"
    + "\nglobalThis.process.once('beforeExit', () => { for (const c of arr(children)) { c.kill(); } });"
    + "\nprocess.kill(process.pid, 0);\n"), [],
    "事件名**判得出来**且不是 exit（beforeExit）时必须放行；process 上不是注册方法的调用（process.kill）也照旧放行");
  // ── 第十三到第十五个正向对照（2026-09-08 第五轮返工·第 5 棒补）：这一轮把「标签模板也算调用」
  //    「那个名字得真被读到、且不许有同名遮蔽」两条收窄了，下面三条钉的是**收窄之后不许假红**的那一面。 ──
  // ⑬ 遍历的是**干净**集合时，标签模板照样放行——checkTagged 要是写成「见标签模板就判」，这条当场假红。
  assert.deepEqual(auditExitHook(mkModule(GOOD + ' tg`清理 ${roots.length} 个临时目录`;')), [],
    '干净值上的标签模板必须放行（污点流不出来）');
  // ⑭ 两个同名的**干净**局部变量必须放行。
  //    **2026-09-09 收官轮改口**：上一版这条钉的是 `declaredCount`（同名遮蔽那一关），那一关已随
  //    可达性分析删掉。今天它钉的是「钩子体里的同名声明不该凭空生出污点」。
  //    **实测**：能让它假红的只有「签字表整条失效」与「自由名字一律染污点」两类变异——
  //    那两类会把**每一条**正向对照一起打红，所以这条今天**不是唯一钉住某一支**的对照，如实写。
  assert.deepEqual(auditExitHook(mkModule(GOOD + ' const n1 = 1; const f2 = (n1) => n1; if (f2(2)) { void 0; }')), [],
    '两个同名的干净局部变量必须放行——同名遮蔽只在「集合调用的返回值落脚点」上才收窄');
  // ⑮ 归一化写法读 `.length`（真实现自己的 `arr(children).length`）必须继续放行——
  //    钉的是 `COLL_SAFE_READS`（集合上放行读 `.length`）与签字表两条一起不许收过头。
  //    **注意它与语料 W8 的分别**：W8 写的是 `wq8(children).length`（未签字的函数），必须判红；
  //    这里写的是 `arr(children).length`（签过字的），必须放行。两条在 AST 上一模一样，
  //    分辨力**全部来自签字表**——上一版靠「接着读 .length 就算被接着用」放行，那时这两条都是绿的。
  //    **实测**：把 `COLL_SAFE_READS` 里的 `length` 拿掉，这条当场假红。
  assert.deepEqual(auditExitHook(mkModule(
    'if (arr(children).length > 0) { for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} } }',
  )), [], '集合交出去、返回值当场读 .length（真实现自己的写法）必须放行');
  // ⑯ **存进名字之后当实参再交出去**（`const kids = arr(children); for (const c of arr(kids))`）必须放行：
  //    钉的是「污点值交给签过字的辅助」这条放行在**转过一手之后**照样成立（`kids` 带着集合污点）。
  //    **2026-09-09 收官轮改口**：上一版这条钉的是 isJudgedRead 的「callee / 实参」那一支，那一支已删。
  //    **实测**：能让它假红的是「签字表实现比对恒不匹配」与「`SIGNED_CLEAN_NAMES` 拿掉」两条。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids = arr(children); for (const c of arr(kids)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '存进名字、再把那个名字当实参交给归一化函数（返回值当遍历源）必须放行');
  // ⑰ **存进名字之后直接当遍历源**（`const kids = arr(children); for (const c of kids)`）必须放行：
  //    钉的是 walk 的 ForOf 那支——带污点的集合当遍历源时，循环变量按 ELEMENT 绑上、随后照常受审，
  //    不该因为「集合是转手来的」就判红。**2026-09-09 收官轮改口**：上一版钉的是 isJudgedRead，那一支已删。
  //    **实测**：与 ⑯ 同一组（签字表两条变异让它假红）。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids2 = arr(children); for (const c of kids2) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '存进名字、那个名字直接当 for…of 的遍历源，必须放行');
  // ── 第十八到第二十三个正向对照（2026-09-08 第六轮返工补）。**2026-09-09 收官轮统一改口**：
  //    这五条原来钉的是可达性分析那一族（`maybeCalled` / `staticTruth` / `collectReads` 的 live /
  //    `isJudgedRead` 的展开与 for 头），那一族已经整套删掉——「读在哪儿、会不会执行」今天**根本不影响红绿**。
  //    它们留着，钉的是另一件同样要紧的事：**这五种花样多的干净写法不许假红**。
  //    **实测**（跑手 ctrlmut：直接量每条对照在每种变异下的红绿）：把 `COLL_SAFE_READS` 里的 `length`
  //    拿掉，⑱⑲⑳㉑㉒ **五条一起假红**——所以它们今天钉的是「集合上读 `.length` 干净」这一支
  //    （外加签字表那两条，那两条会把每一条对照都打红）。㉓ 不在这一组里（它读的不是 `.length`）。
  //    原来那几行理由（maybeCalled / staticTruth / isJudgedRead）已删，不留在这里当假注释。 ──
  // ⑱ **IIFE**：当场就被调用的箭头，体里读集合的 `.length` 必须放行。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids3 = arr(children); (() => { if (kids3.length > 0) { void 0; } })(); '
    + 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], 'IIFE 体里的读必须算数——量具跟不出谁最后拿到那个函数时，一律当它会执行');
  // ⑲ **具名箭头**：`const g = () => kids.length; if (g() > 0)` 必须放行（箭头体里只读了 `.length`，
  //    箭头自己因此不带污点，`g()` 也就不是「把污点值当函数调」）。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids4 = arr(children); const g4 = () => kids4.length; if (g4() > 0) { void 0; } '
    + 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '具名箭头真被调用时，它体里的读必须算数');
  // ⑳ **函数声明**：同上，换成 `function g5() { return kids5.length; }` 的形状。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids5 = arr(children); function g5() { return kids5.length; } if (g5() > 0) { void 0; } '
    + 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '函数声明真被调用时，它体里的读必须算数');
  // ㉑ **读在 for 头的三段里**（`for (let i = 0; i < kids.length; i++)`）必须放行——
  //    普通的下标循环是真实现里也会有的写法，不该因为集合带污点就判红（读的是 `.length`）。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids6 = arr(children); for (let i6 = 0; i6 < kids6.length; i6++) { void 0; } '
    + 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], 'for 头里的读必须算数（只有恒假条件的循环体才不算）');
  // ㉒ **嵌套条件里读集合的 `.length`** 必须放行：`if (roots.length) { if (kids7.length > 0) …`
  //    ——`roots` 是签过字的干净名字（签字表里那一条要是拿掉，这句当场假红，变异 H11 实测）。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids7 = arr(children); if (roots.length) { if (kids7.length > 0) { void 0; } } '
    + 'for (const c of arr(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '判不出真假的分支里，读照常算数（staticTruth 判不出来就当两边都可能跑）');
  // ㉓ **展开成实参交给签过字的辅助**（`arr(...kids8)`）必须放行：钉的是 checkCallLike 里
  //    `ts.isSpreadElement(a) ? a.expression : a` 那一步——展开位的污点要认得出来（否则语料 Q10 掉绿），
  //    同时签字表的放行对展开位同样成立（否则这条假红，实测：签字表那两条变异让它假红）。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids8 = arr(children); for (const c of arr(...kids8)) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '存进名字、再展开成实参交给归一化函数（返回值当遍历源）必须放行');
  // ㉔ **无标签模板串里的污点值**照旧不判（与 `void c` 同待遇，写在头注事实清单的「接不住的」那一张）：
  //    它只做字符串转换，标签函数拿不到真句柄。**有标签**的那一种已经是语料 V8（必须判红）。
  //    这条钉的是 checkTagged 的射程：写成「见模板串就判」这条当场假红。
  assert.deepEqual(auditExitHook(mkModule(
    'const kids9 = arr(children); void `共 ${kids9.length} 个子进程`; for (const c of kids9) { try { if (c.pid) process.kill(c.pid); } catch {} }',
  )), [], '无标签模板串里的 ${<集合>.length}（只做字符串转换）必须放行');
  // ── ㉙..㉜（2026-09-09 收官接力轮补）：这一轮新钉的两条规则（审计面默认拒绝 / 不带括号的调用）
  //    **不许假红**的那一面，外加一条把假注释改成事实的对照。 ──
  // ㉙ `arr?.(children)`：可选调用的 callee 就是那个**裸标识符**，`?.` 只挡 nullish、调的还是签过字的
  //    同一份实现，必须放行。上一版 SIGNED_COLL_HELPERS 的头注把 `arr?.(…)` 写进了「不算裸标识符」，
  //    与代码实际行为相反（实测放行）——注释已更正，这条把事实钉住，免得下一个人照那句假注释去「修」。
  assert.deepEqual(auditExitHook(mkModule('for (const c of arr?.(children)) { try { if (c.pid) process.kill(c.pid); } catch {} }')), [],
    '可选调用 arr?.(children)：callee 还是签过字的裸名字，必须放行');
  // ㉚ for…in 枚举**干净**名字（签过字的 roots）必须放行——新加的 ForIn 那条要是写成「见 for…in 就判」，
  //    这条当场假红。判的只有「枚举源带污点」那一种（语料 Y12）。
  assert.deepEqual(auditExitHook(mkModule(GOOD + ' for (const k in roots) { void k; }')), [],
    'for…in 枚举签过字的干净名字必须放行（只有枚举带污点的值才判）');
  // ㉛ `import p from 'node:process'` 认成 process 别名之后，**干净**钩子必须照旧放行：
  //    钉的是 isDeclaredNamePos 里新补的 import 那三支——不补的话，`p` 在**自己的声明位**上
  //    就被 checkProcessEscapes 当成「把 process 当值取走」判红＝假红（实测过）。
  assert.deepEqual(auditExitHook([
    "import ap from 'node:process';",
    "import { rmSync } from 'node:fs';",
    'const arr = (x) => (Array.isArray(x) ? x : [x]).filter(Boolean);',
    'export function registerSmokeCleanup(children, roots) {',
    "  ap.on('exit', () => {",
    `    ${GOOD}`,
    '    for (const r of arr(roots)) { try { rmSync(r, { recursive: true, force: true }); } catch {} }',
    '  });',
    '}',
  ].join('\n')), [], "import 进来的 process 别名上挂的干净钩子必须放行（认得出它是 process，不是判红）");
  // ㉜ 赋值式别名（`let p; p = process;`）同上：认出来之后干净钩子必须放行。
  //    checkProcessEscapes 里 `p.left === cur` 那一支要是漏掉，赋值左边那个 p 会被当成「process 被当值取走」＝假红。
  assert.deepEqual(auditExitHook([
    "import { rmSync } from 'node:fs';",
    'const arr = (x) => (Array.isArray(x) ? x : [x]).filter(Boolean);',
    'let pp;',
    'pp = process;',
    'export function registerSmokeCleanup(children, roots) {',
    "  pp.on('exit', () => {",
    `    ${GOOD}`,
    '    for (const r of arr(roots)) { try { rmSync(r, { recursive: true, force: true }); } catch {} }',
    '  });',
    '}',
  ].join('\n')), [], '赋值式绑出来的 process 别名上挂的干净钩子必须放行');
  // 「整份文件里根本没有退出钩子」这一条 mkModule 造不出来（它一定带钩子），单写一条：
  assert.ok(auditExitHook("const arr = (x) => x;\nexport function registerSmokeCleanup(children) { void children; }").length > 0,
    '整份共用件里没有 process.on(\'exit\') 兜底钩子时必须判红');
  // ── 差集检查（铁律 0·总纪律第四条）：把**被删掉的那两行旧判据原样**跑在新语料上，逐条比对
  //    「旧闸判红、新闸放行」的有没有。有一条就是覆盖面变小了，当场红并点名。
  //    （旧闸①要求钩子体里出现字面 `process.kill(c.pid)`；旧闸②禁止 400 字窗口内出现 `c.kill()`。）
  const LEGACY: Array<[string, (s: string) => boolean]> = [
    ['旧闸①「必须按子进程 pid 发信号」', (s) => !/process\.kill\(c\.pid\)/.test(s)],
    ["旧闸②「退出钩子 400 字窗口内不许有 c.kill()」", (s) => /process\.on\('exit'[\s\S]{0,400}?c\.kill\(\)/.test(s)],
  ];
  const shrunk: string[] = [];
  for (const [id, body, o] of [...corpus.map(([a, b]) => [a, b, {}] as [string, string, Parameters<typeof mkModule>[1]]),
    ...corpusX, ['GOOD 与真实现同形', GOOD, {}] as [string, string, Parameters<typeof mkModule>[1]]]) {
    const mod = mkModule(body, o);
    const oldRed = LEGACY.filter(([, f]) => f(mod)).map(([n]) => n);
    const newRed = auditExitHook(mod).length > 0;
    if (oldRed.length && !newRed) shrunk.push(`${id}（${oldRed.join('＋')}判红，新闸放行）`);
  }
  assert.deepEqual(shrunk, [], '覆盖面变小了（旧闸挡得住、新闸放行）：' + shrunk.join('；'));
  // 最后才是真文件：它必须过。这是本条唯一一处读源码的断言。
  const helper = fs.readFileSync(new URL('./_smoke-teardown.mjs', import.meta.url), 'utf8');
  assert.deepEqual(auditExitHook(helper), [], '共用件 _smoke-teardown.mjs 的退出钩子出问题了');
  // 铁律 0·两条并存：被换掉的那两行旧判据**原样留着**跑在真文件上（就是上面 LEGACY 里那两条）。
  // 新闸是 AST、覆盖面更大，但「两条并存」比「相信新闸包住了旧闸」可靠——旧闸认的是字面拼法，
  // 留着一分钱不花。合成一条断言是为了不往源码文本断言的棘轮上添一笔（判据一条没少）。
  const legacyOnReal = LEGACY.filter(([, f]) => f(helper)).map(([n]) => n);
  assert.deepEqual(legacyOnReal, [], '被换掉的两行旧判据仍要跑在真文件上（铁律 0）：' + legacyOnReal.join('；'));
});

// ── 退出钩子审计 ────────────────────────────────────────────────────────────────
// 2026-09-07 首建正则 → 09-08 第三轮换 AST → 第四轮把「未识别」那一支改成拒绝 → 第五、六轮补提前放行
// → **2026-09-09 收官轮：把「按形状放行」整条拆掉，改成「污点传播 + 签字表」**。
//
// 演化史与每一版怎么被推翻的（留着，因为每一版都自述过「已经完备」）：
//   · 首建＝两行正则（`process.kill(c.pid)` 必须在、400 字窗口内不许有 `c.kill()`）——五种同类写法全放行；
//   · 第二版＝**枚举式白名单正则**——复核逐条打进 10 种邻居写法，10 种全部放行（`c?.kill()` 离它挡住的
//     B2 只差一个问号），注释却写着「调任何方法一律违例」；
//   · 第三版＝ TypeScript AST 污点传播，但 `levelOf` 对**没写进 if 链的节点一律 `return null`**（＝放行），
//     九种整份零违例——抽象层级升了一级，「遇到没见过的形状就放行」一个字没变；
//   · 第四版＝把 `levelOf` 那一支翻过来：**认不出的形状按带污点处置**（今天还在，见下面台账 ⑤）；
//   · 第五版＝把兜底**前面那一排提前放行**逐条署名（值走不到兜底，等于兜底不存在）；
//   · 第六版＝「拆了会红」不等于「挡得住」：`readNames` 按文本判、标签模板不进分发表……；
//   · **第七版（2026-09-09 收官轮）＝拆掉最后一条「按形状猜」的放行路。**
//     第五、六版给「集合当实参传出去」留的白名单是「这次调用的**返回值**落在一个随后继续受审的地方」，
//     底下压着一整套可达性分析（`readNames` / `collectReads` 的 live / `maybeCalled` / `staticTruth` /
//     `isJudgedRead` / `declaredCount` / `resultReceipt`）。那套分析的**默认值是「算它被读到了」**——
//     判据认不出的语句种类一律 live、认不出的函数一律「可能被调」、判不出真假的判别式一律「两边都跑」。
//     于是每轮复核都能再挖出一批静默：第 7 轮 13 条、第 8 轮 20 条、第 9 轮 22 条（`switch (0)` 的死 case、
//     `0 && x`、`if (0n)`、`let g; g = () => d.length`、对象方法/getter/类方法/数组元素里的函数体、
//     具名函数与类表达式的名字遮蔽……），而它们与已堵上的形状常常**只差一个 token**。
//     补 A、补 B，A∩B 还漏着——那是组合爆炸，不是「还差几个写法」。
//     本轮的换法：**「量具跟不进那个函数」是事实，跟返回值怎么接毫无关系。**
//     污点值当实参传出去一律违例；要放行，就得有人把那个函数**连同实现逐字**签进 `SIGNED_COLL_HELPERS`。
//     那套可达性分析连同 `resultReceipt` 一起删掉了——它们只服务于那条已经不存在的放行路；
//     它们守着的所有语料（U1..U21、Z1/Z2、T1..T11）今天照样判红，只是红在更靠前的一条规则上。
//   · **第八版（2026-09-09 收官接力轮）＝把同一条道理补到「钩子体之外」的两处。**
//     第七版把**钩子体里**那条「按形状猜」的放行路拆掉了，可它没管两件事，自查各造样本一打就穿：
//     ① **审计面自己**只从调用点认钩子（`process.<注册方法>('exit', …)`）——把 process 先搬到别处
//        （赋值式别名 / 解构 / import / `??` / 数组 / 逗号 / 对象 / 反射 / 运行期取模块）再挂钩子，
//        整族**整片看不见**：不是判红也不是放行，是钩子体压根没进审计（九条实测 `auditExitHook(...) === []`）。
//        收法：`process` 这个值只有三个正当去处，别的一律判红（checkProcessEscapes）。
//     ② **写法上看不见括号、实际却在污点值上调了方法**的四种（`for…of` 遍历句柄、展开句柄、
//        `for…in` 枚举、装饰器）——「以污点值为 receiver 的调用一律违例」那条对它们从不执行。
//     两处的病根与前七版同一个：**判据的分发表只认它写过的形状**。这一版把两处都改成「落在署名清单之外就判红」。
//
// ── **一个「读了受管值」的表达式只有两个去处**（收官轮的形状）────────────────────────────
//   ① 判据认得出它在干什么 → 落进一本账（下面的「提前放行台账」逐条署名，每条都有正向对照钉着）；
//   ② 判据认不出            → 报违例，要放行就得有人在签字表 / 台账上写一句理由。
//   「认不出所以放过」这一支**不在下面的台账里**——台账每一条后面都写着「一个我从没见过的写法走到这里
//   会怎样」，答案都是「被认出来了」或「落到②」。这不是一句总断言：台账就是全部出口，逐条可查、逐条有变异回测。
//
// ── 事实清单·一：**今天接得住的**（每条都真造过样本、跑过；后面是守着它的样本编号）──────────
//   · 以污点值为 receiver 的调用：`.kill()` / `?.kill()` / `["kill"]()` / `[m]()` / 放行属性当方法调
//     （B1..B6、N1、N6、N9、M13）；callee 不是标识符也算（R11）；`new X(c)` 与 `f(c)` 同待遇（R8、R18）；
//     标签模板 ``tag`${c}` `` 按调用判（T3/T4、V8）。
//   · **写法上看不见括号、实际却在污点值上调了方法的那一族**（2026-09-09 收官接力轮补，Y10..Y13）：
//     把句柄当 `for…of` 的遍历源或展开进数组字面量（都是在调 `[Symbol.iterator]()`）、
//     把带污点的值当 `for…in` 的枚举源、装饰器 `@c class K {}`（＝ `c(K)`）。
//   · **污点值当实参传出钩子体：一律违例**（N3、N7、M12、R19、Q9..Q16、Z1/Z2、T1..T11、U1..U21、W1..W8）
//     ——含解构声明整族、纯表达式语句、接进成员路径、当遍历源、接着读 `.length`、
//     存进一个后面读/不读的名字……**「怎么接」这一整族今天不再影响红绿**。
//     唯一放行口：callee 是 `SIGNED_COLL_HELPERS` 里签过字的**裸标识符**、钩子体里没被重新声明、
//     且模块级实现**逐字**对得上（正向对照 GOOD/⑩/⑮/⑯/⑰；反例 X4..X7）。
//   · 污点值写给成员路径 / 下标 / **钩子体外的名字**、return 出去、throw 出去（M8、M9、R9、V9、V11）；
//     复合赋值照样传播污点（R6）。
//   · for-of 的循环变量不是钩子体里声明出来的名字时，只要遍历源带污点就违例（Q1..Q3、R16、V10）；
//     绑定模式里的默认值与计算键照走（Q4..Q8、R13/R14/R20/R21）。
//   · 读：ELEMENT 只放行 `pid/exitCode/signalCode/killed` 四个静态名，集合只放行 `.length`，
//     下标取句柄的成员一律违例（M5..M7、M11、R17）。
//   · **未识别的表达式形状**：`levelOf` 兜底——只要任一子节点带污点，就按更严的一侧把污点带出去
//     （R1..R5、R10、R12；逗号表达式、对象/数组字面量、模板串、`new`、复合赋值、三元、箭头体……）。
//   · **污点源**（收官轮重写，见 auditHookBody 里那段头注）：包住钩子那几层函数的形参、
//     以及**钩子体里真引用到的**模块作用域声明，一律按集合污点起步；签过字的名字才算干净
//     （X1/X2/X3、正向对照 ㉕㉖㉗㉘）。名字里含 `children` 的自由名另算一条（X8）。
//   · **审计面**：`process` 上 Node 的 EventEmitter 注册 API 全集——`on` / `once` / `addListener` /
//     `prependListener` / `prependOnceListener`（V1..V4）；`process` 认字面 `process`、
//     `globalThis/global/window/self` 上的（含下标）、同文件 `const p = process` 与 `let p; p = process`
//     绑出来的别名（走到不动点，Q17..Q22、Y1）、`import p from 'node:process'` 绑进来的名字（Y3）；
//     方法名或事件名**判不出来**一律判红（Q20/Q23/Q24）；注册方法被当**值**取下来
//     （`process.on.call(…)` / `const f = process.once`）一律判红（V5/V6）；
//     process 上一个量具不认识的方法、却带着可判定的 `'exit'` 字面量和一个就地函数，判红（V7）；
//     第二个实参不是就地写的函数 ⇒ 判红（M1）；整份文件里找不到钩子 ⇒ 判红；解析失败 ⇒ 判红（P1）。
//   · **审计面的默认拒绝那一半**（2026-09-09 收官接力轮补，checkProcessEscapes）：`process` 这个**值**
//     只有三个正当去处——直接取成员、`const p = process`、`p = process`。落在这三种之外一律判红
//     （Y2/Y4..Y8：解构注册方法、`process ?? …`、`[process]`、`(0, process)`、`{ p: process }`、
//     `Reflect.get(process, 'on')`），运行期取模块（`await import('node:process')` / `require('process')`）
//     同样判红（Y9）。**这一族改前是「整片看不见」**：不是判红也不是放行，是钩子体压根没进审计。
//   · 兜底两条：钩子体里必须真的取出过一个 ELEMENT（B7）、必须存在 `process.kill(<ELEMENT>.pid …)`
//     （K1..K5 各钉一种混过去的写法）。
//
// ── 事实清单·二：**今天接不住 / 会认错的**（都是在本机实测过的事实。这张表是「试过、确实接不住的
//    那些」，不是「除此之外都覆盖了」——试出新的就往这张表上加）────────────────────────────
//   · **钩子体之外的函数体，本闸一个字都不看。** 这是最大的一块：把 `h.kill()` 写进模块作用域里 `arr`
//     自己的函数体（样本 C4）、或让标签函数在模块作用域里闭包着句柄（C5），auditExitHook 都 violations=0。
//     收官轮把它从「靠形状猜」改成了「靠签字」——`arr` 的实现逐字钉在 `SIGNED_COLL_HELPERS` 里，
//     改一个字签字就对不上、当场判红（样本 X4）。所以今天这块代价缩到了「签字表里那几行实现本身」：
//     谁改了它、谁就得重新读一遍并重新签。**没有缩到零**：签字表里的那行实现是人读过之后写下的判断，
//     不是量具证明出来的。
//   · `process.on('beforeExit'|'SIGINT', …)` 里碰句柄本闸不判（正向对照 ④/⑫ 钉着必须放行）。
//     理由：那两个事件跑在 libuv 还健康的时候，碰句柄不撞 uv 断言——这是**射程**，不是没看见。
//     `once('exit')` 曾经也被算进「射程」，收官轮改判了（同一个事件、同一处风险，那是漏不是射程）。
//   · 别的对象上的事件注册（`bus.on('exit', …)` / `emitter.once('exit', …)`）不看（正向对照 ⑥）。
//     共用件自己的 `c.once('exit', fin)`（在 finishSmoke 里、不在退出钩子里）就是靠这一条放行的。
//   · 污点源里，**哪儿都没声明过的裸名字**（`Object` / `Reflect` / `console` / 全局对象上的东西）按干净算
//     （正向对照 ㉘）。理由：它们不是调用方递进来的值。代价：真有人把句柄挂到全局对象上、再从钩子里
//     `globalThis.kids[0].kill()`，`globalThis` 干净 ⇒ 读出来的也干净 ⇒ 看不见。
//   · 要求 `process.kill(<句柄>.pid)` 这一种**字面形状**。先 `const p = c.pid;` 再 `process.kill(p)` 判红（假红）
//     ——刻意与被替换掉的旧闸①同口径，免得差集检查里冒出「旧红新绿」。
//   · 钩子体写成 `function*` 时，`yield <句柄>` 这条出口不认（实测放行）。今天不补：生成器函数当钩子在 Node 里
//     根本不会执行函数体，不是真风险；如实记着。
//   · **字符串转换不当成「碰句柄」**：**无标签**模板串里的 `${c}`、`c + ''`、`` `${c}` `` 都不判违例
//     （正向对照 ㉔，刻意）。理由：转换走的是 `Object.prototype.toString`，不进 libuv 句柄内部。
//     **但转换出来的值照样带着污点继续受审**——2026-09-09 收官接力轮实测：`const s = c + ''; s.kill()`
//     与 ``const s = `${c}`; s.kill()`` 两条都判红（levelOf 的兜底把污点带过了这一层）。
//     **有标签**的那一种按调用判（T3/T4、V8）。
//   · **只读不动的写法不判**：`void c`、光秃秃一句 `c;`、`if (c)`、`switch (c) {…}`——读一个名字本身
//     不碰句柄，值也没交出去；污点照样留在表里，后面真碰它时才报（实测：`switch (c) { default: c.kill(); }` 判红）。
//   · **审计面新规则往红那一侧的代价**（2026-09-09 收官接力轮，如实写）：`typeof process !== 'undefined'`、
//     `if (process)`、`fn(process)` 这类与挂钩子无关的写法也会判红，得改写成取成员或先 `const p = process`。
//     另外，process 的**别名名字要是在钩子体里被用到**（`pp.kill(c.pid)`），它是个模块级名字 ⇒ 带污点 ⇒ 判红，
//     得进 `SIGNED_CLEAN_NAMES` 签一条。共用件今天两种写法都没有（正向对照 ㉛/㉜ 走的是「别名只在注册处出现」）。
//   · 转手一道再受审的写法会**假红**：`const other = dead; other.length` ——`dead` 那次调用早就被
//     「当实参传出去」判红了，与转手无关；这一条留在这里是提醒下一个人：本闸往红的方向错。
//   · 同一份文件里另有一个恰好也叫 `children`、或恰好与某个模块级名字同名的无关变量，会被当成污点集合（假红）。
//   · **签字表是要维护的**（往红那一侧的日常代价，写清楚免得下一个人以为闸坏了）：钩子体里引用到的
//     模块级名字只要没进 `SIGNED_CLEAN_NAMES` 就带污点——把 `import { rmSync }` 改名成
//     `import { rmSync as rm }`、给共用件新加一个模块级辅助函数、或者把形参 `roots` 改个名字，
//     都会当场判红，得回签字表上加一条并写明理由。这是**故意**的：新来的外来值默认不可信。
//   · eval / 动态拼出来的代码、跨文件调用链，一概看不见（也不打算看）。
//   · **这份清单是怎么量出来的**：2026-09-08 第四轮拿 27 种「判据从没写进 if 链」的写法逐条打过一遍
//     （IIFE、`children.at(0)`、`[...children].pop()`、`Array.from(children)[0]`、`queueMicrotask`/`setTimeout`
//     里的回调、`c?.["kill"]?.()`、`(c ?? {})`、`c.kill.bind(c)`、`delete c.stdin`、`c.stdin ??= null`、
//     模板串里调方法、class 构造器、switch/do-while/标签语句、getter、数组 rest、对象 rest、
//     `Reflect.get`、JSON 往返……）——25 条当场判红；2026-09-09 收官轮又把复核第 9 轮自造的 20 条
//     「可达性」形状与我自己造的 12 条（污点源 / 签字表 / 审计面）逐条跑过一遍，**全部判红**，
//     其中**一条判据都没有为它们单独新加**——它们是被「当实参传出去一律违例」这一条顺手接住的。
//     **2026-09-09 收官接力轮**又自造了 22 条（跑手 `<scratchpad>/p9end/probe.mts`）：其中 13 条实测静默放行、
//     归成两族——**审计面**九条（把 process 搬到别处再挂钩子，钩子体压根没进审计）与**不带括号的调用**四条
//     （`for…of` / 展开 / `for…in` / 装饰器）。这两族**各收成一条结构性规则**（checkProcessEscapes、
//     walk 的三支 + 装饰器分发），不是一条一条补；语料 Y1..Y13 留作回归。
//     铁律 0 对照（`<scratchpad>/p9end/hookcmp.mjs` + `hookcmp.mts`：HEAD 版判据与现版喂同一批 168 条样本）：
//     **HEAD 红 → 现版绿 0 条**，HEAD 绿 → 现版红 13 条（正是新加的那 13 条 Y 语料）。
//
// ── **提前放行台账**（必填·逐条署名）：判据里每一处「返回放行 / 无污点 / 不判 / 跳过」都在这里。
//    每条后面回答同一个问题：**「一个我从没见过的写法走到这个出口，它是被认出来了，还是只是没被认出来？」**
//    ——答案是后者的，本轮已经改成走②（报违例）。 ────────────────────────────────────────
//   ① `levelOf` 白名单①（标识符查污点表；查不到 ⇒ 干净）——**这是污点的源头**。
//      收官轮之前它只是一条名字启发式（名字里含 children 才算集合），那确实是「没认出来」：
//      钩子多收一个形参 `procs`、在体里 `for (const z of procs) z.kill()`，两条兜底喂饱之后整份零违例
//      （实测 GREEN）。现在源头是**默认拒绝**的：从外面拿到的名字（外层形参 + 钩子体里真引用到的
//      模块级声明）一律带污点，要干净就得进 `SIGNED_CLEAN_NAMES` 写理由。
//      走到这个出口的只剩两类：钩子体自己声明、值被量具跟着的名字（认出来了），
//      和哪儿都没声明过的裸全局（认出来了——它不是调用方递进来的值；代价写在事实清单·二里）。
//   ② `levelOf` 白名单②（ELEMENT 上读那四个静态名、COLLECTION 上读 `.length`）——读出来的是数字/布尔，
//      不是句柄。**只放行读，不放行调**（`c.killed()` 由 M13 钉着必须红）。名字是写死的白名单，
//      没见过的属性名走的是另一侧（判红），不是这个出口。
//   ③ `levelOf` 白名单③（receiver 干净 ⇒ 从它身上读出来的东西干净）——安全的前提是「把污点写进一个
//      非钩子体本地的落脚点」在**赋值那一刻**就判红了（M8 钉着成员路径、V9/V11 钉着体外的名字）。
//      所以一个干净 receiver 身上藏不住句柄。**这一条今天的漏洞写在事实清单·二里**（全局对象上藏句柄）。
//   ④ `levelOf` 白名单④（`children[i]` ＝遍历取元素）——取出来的按 ELEMENT 算，把污点**升级**成更严的一级，
//      不是放行（正向对照 GOOD2 钉着）。
//   ⑤ `levelOf` 的**兜底**（函数体最后那段）——这就是「未识别」那一支：`ts.forEachChild` 扫一遍子节点，
//      任一子节点带污点就按更严的一侧带出去。**一个我从没见过的表达式形状走到这里，得到的是污点**，
//      随后任何一次碰它都会被点名（变异 H17：把它改回 `return null`，语料当场掉红）。
//   ⑥ `checkRead` 的 `reported` 去重、`bind` 的 `if (!level) return`、`bindPatternDefaults` 的两处早退、
//      `worse` 的 `|| null`、`isPidRead` 的 false、`checkTagged` 的空实参列表 ——结构性空操作，
//      没有输入能让它们单独决定红绿（登记在下面的零覆盖台账里，不假装它们被测着）。
//   ⑦ `walk` 的 ForOf 分支：遍历源**干净**时循环变量写成什么形状都不判（正向对照 ⑪）——理由是
//      「污点流不出来」，认出来了。遍历源带污点时，循环变量必须是钩子体里声明出来的名字，
//      否则判红（Q1..Q3、R16、V10）。
//   ⑧ `walk` 的 VariableDeclaration / Parameter 分支：绑定模式里的默认值与**计算键**照走（Q4..Q8）。
//   ⑨ `checkCallLike` 的实参规则：**污点值一律违例**，唯一放行口是 `SIGNED_COLL_HELPERS`
//      （四条同时成立：裸标识符 / 名字在表里 / 钩子体里没被重新声明 / 模块级实现逐字对得上，
//      变异 H4..H7 各自有样本逼红）。一个我从没见过的 callee 走到这里 ⇒ 不在表里 ⇒ 判红。
//   ⑩ 审计面入口（`findHooks`）的早退，源码里逐条标着 ⓪..⑤：不是 process 上的调用（`bus.on`，认出来了）、
//      process 上**可判定**且不在 Node 注册 API 全集里的方法（`process.kill`，认出来了；但同一次调用里
//      同时出现可判定的 `'exit'` 与就地函数时判红，V7）、**可判定**且不是 exit 的事件名（`beforeExit`，
//      认出来了、是射程）。**判不出来的一律判红**（Q20/Q23/Q24）。
//   ⑪ `!node` 之类的纯空守卫——没有输入能让它们决定红绿。
//   ⑫ `walk` 的**分发表**（哪些节点被送去审调用面）：CallExpression / NewExpression / TaggedTemplateExpression
//      / PropertyAccess / ElementAccess。**没写进这张表的形状不会静默漏掉**——它们的值照样要过 `levelOf`，
//      而 `levelOf` 的兜底（⑤）是默认拒绝：污点会一路带到某个**写进表里**的位置上被点名。
//      今天已知走不到点名的只有 `yield <句柄>`（生成器钩子，事实清单·二里单独记着，刻意不补）。
//   ⑬ `isMemberNamePos`（成员名 / 键名位的标识符不算自由名字）——防的是把 `c.pid` 的 `pid`、
//      `{ a: 1 }` 的 `a` 误当成外来名字（往假红的方向）。**今天单独关掉逼不红**，见零覆盖台账。
//   ⑭ `checkProcessEscapes` 的三个放行去处（2026-09-09 收官接力轮新增的出口，逐条署名）：
//      · **直接取成员**（`process.<成员>` / `process['<成员>']`）——认出来了：值没被搬走，
//        这次取成员随后由 findHooks 的 ⓪..⑤ 逐条判；
//      · **`const p = process`**、**`p = process`**（落脚点是个**裸名字**）——认出来了：
//        `collectProcessAliases` 走到不动点把这个名字也当 process，随后在它上面挂的钩子照常审（Y1、㉛/㉜）。
//      一个我从没见过的取法（塞进数组/对象/实参/解构/三元/`??`/标签模板…）走到这里，落在这三种之外 ⇒ **判红**。
//      `isDeclaredNamePos` 里新补的 import 三支（ImportClause / NamespaceImport / ImportSpecifier）
//      是这条规则的**声明位豁免**：不豁免的话 `import p from 'node:process'` 在自己的声明位上就假红（㉛ 钉着）。
//   ⑮ `walk` 的 ForIn 分支：枚举源**干净**时不判（正向对照 ㉚）——认出来了，污点流不出来；
//      枚举源带污点时判红（Y12）。
//   ⑯ `walk` 的 SpreadElement 分支：只判**数组字面量里展开一个 ELEMENT**（Y11，那是在调 Symbol.iterator）。
//      展开一个 COLLECTION（`[...children]`）不判——认出来了：那只是把集合摊成数组，摊出来的值照样
//      带着集合污点继续受审（M2 钉着后续的 `d.kill()` 判红）。实参位上的展开归 checkCallLike（Q10、㉓）。
//   ⑰ `walk` 的 Decorator 分支：装饰器表达式**自己就是一次调用**（`@c.foo()`）时不在这儿报——
//      认出来了：那次调用照常被 walk 分发给 checkCall，在那儿判，别报第二遍。
//
// ── **今天单独关掉逼不红的（＝零覆盖）**——2026-09-09 收官轮按 git diff 机械清点决策点、逐个关掉真跑
//    之后的实测清单。如实记，不写成「每条规则都有覆盖」。 ────────────────────────────────
//   ① **本轮新增/改写的判据，逐条关掉都当场红**（变异编号见本轮报告的变异表）：
//      注册 API 全集（H1）、注册方法被当值取走（H2）、不认识的方法名 + 'exit' + 就地函数（H3）、
//      签字表四条（H4/H5/H6/H7）、污点源三条（H8/H9/H10）、`SIGNED_CLEAN_NAMES`（H11）、
//      赋值落脚点（H12）、for-of 循环变量落脚点（H13）、具名函数/类表达式的名字**不算**钩子体绑定（H14）、
//      当实参那条整条（H16）、`levelOf` 兜底（H17）、钩子形参入账（H18）——共 17 条，17 条全红。
//      **2026-09-09 收官接力轮新增的 11 条（H19..H29），逐条关掉真跑，11 条全红**（跑手
//      `<scratchpad>/p9end/mut.mjs`，每条按备份 Buffer.compare 逐字节还原，11/11 OK）：
//      别名收集的 import 支（H19·Y3）、别名收集的赋值式支（H20·Y1）、`checkProcessEscapes` 整条（H21·Y2/Y4..Y8）、
//      运行期取模块那一支（H22·Y9）、赋值左边那一支（H23·正向对照 ㉜ 假红）、`isDeclaredNamePos` 的 import 三支
//      （H24·正向对照 ㉛ 假红）、ForOf 遍历源是句柄（H25·Y10）、数组字面量里展开句柄（H26·Y11）、
//      ForIn 枚举源带污点（H27·Y12）、装饰器当调用（H28·Y13），外加一条**反向**变异：
//      把 ForIn 那条写成「见 for…in 就判」（H29）⇒ 正向对照 ㉚ 当场假红。
//      另跑一组**专量正向对照**的变异（跑手绕开断言顺序、直接量每条对照的红绿）：
//      `COLL_SAFE_READS` 去掉 length ⇒ ⑧⑩⑮⑱⑲⑳㉑㉒ 八条假红；
//      `levelOf` 白名单③改成恒判集合 ⇒ ⑪⑬ 两条假红；
//      签字表实现比对恒不匹配 / `SIGNED_CLEAN_NAMES` 拿掉 / 自由名字一律染污点 ⇒ 每条对照一起假红。
//      **一条如实的负结果**：`collectFree` 改成「fromOutside 里的名字一律染污点」（不看钩子体有没有
//      真引用到）——**没有任何一条对照掉红**，所以正向对照 ㉗ 并没有钉住那一支，已在它自己的注释里写明。
//   ② **零覆盖·今天造不出能单独逼红的样本**：
//      · `isMemberNamePos`（台账 ⑬）——变异 H15 把它改成恒 false，三条测试照样全绿。
//        原因：`levelOf` 从不在成员名位上查污点表（属性访问只看 receiver，对象字面量的键名在兜底里
//        另有一条跳过），所以即便把成员名误当成自由名字，也没有一条规则会因此改判。
//        留着不删：它防的是「将来有人把某条规则改成按名字文本查表」时当场塌。如实记，不假装它被测着。
//      · 台账 ⑥ 那一组结构性空操作（`reported` 去重、`bind`/`bindPatternDefaults` 的早退、`worse` 的
//        `|| null`、`isPidRead` 的 false、`checkTagged` 的空实参列表）——2026-09-08 第四轮起就登记在册，
//        本轮没有改动它们，结论沿用。
//      · `createSourceFile` 的 try/catch（TS 解析器对任意字符串都不抛，语法坏掉走 parseDiagnostics，P1 守着）；
//        `isAssignOperator` 的上界；`unwrapExpr` 里的 `ts.isAwaitExpression`（退出钩子是同步的）。
//   ③ **本轮删掉的那一整套可达性分析**（`resultReceipt` / `readNames` / `collectReads` 的 live /
//      `maybeCalled` / `staticTruth` / `isJudgedRead` / `nameReallyRead` / `declaredCount` / `mentioned`）
//      连同它们的零覆盖登记一起没了——它们服务的那条放行路已经不存在。**它们守着的语料一条没删**
//      （U1..U21、Z1/Z2、T1..T11 全在，今天照样判红），差集检查（LEGACY）与真文件断言也一字未动。
/** 钩子体内允许**读**的属性（读属性不碰 libuv 句柄）。调方法一律不许——这是默认拒绝那一半。 */
const HANDLE_SAFE_READS = new Set(['pid', 'exitCode', 'signalCode', 'killed']);
type HandleTaint = 'coll' | 'elem';

/** 剥掉不改变值的外壳（括号 / 非空断言 / await / as / satisfies）。审计面入口与钩子体两边共用一份。 */
function unwrapExpr(n: ts.Node): ts.Node {
  let x = n;
  for (;;) {
    if (ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x) || ts.isAwaitExpression(x)) { x = x.expression; continue; }
    if (ts.isAsExpression(x) || ts.isSatisfiesExpression(x)) { x = x.expression; continue; }
    return x;
  }
}
/** 可判定的字符串字面量文本；**判不出来返回 null**（调用点一律按默认拒绝处置，不猜）。 */
function litText(n: ts.Node | undefined): string | null {
  if (!n) return null;
  const x = unwrapExpr(n);
  return (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) ? x.text : null;
}
/** 全局对象的几种写法：`globalThis.process` / `global.process` / `globalThis['process']` 都是同一个 process。 */
const GLOBAL_HOSTS = new Set(['globalThis', 'global', 'window', 'self']);
/** `import p from 'node:process'` 的模块名两种写法——绑出来的就是那个 process 对象。 */
const PROCESS_MODULES = new Set(['process', 'node:process']);
/**
 * 这个表达式是不是「那个 process 全局对象」。认三种写法：字面 `process`、`<全局宿主>.process`
 * （含下标写法），以及同一份文件里 `const p = process;` 绑出来的别名（aliases）。
 * 上一版只认字面标识符 `process`，于是 `globalThis.process.on('exit', 坏钩子)` 整片看不见（实测双绿）。
 */
function isProcessRef(e: ts.Node | undefined, aliases: Set<string>): boolean {
  if (!e) return false;
  const x = unwrapExpr(e);
  if (ts.isIdentifier(x)) return x.text === 'process' || aliases.has(x.text);
  if (ts.isPropertyAccessExpression(x)) return x.name.text === 'process' && ts.isIdentifier(x.expression) && GLOBAL_HOSTS.has(x.expression.text);
  if (ts.isElementAccessExpression(x)) return litText(x.argumentExpression) === 'process' && ts.isIdentifier(x.expression) && GLOBAL_HOSTS.has(x.expression.text);
  return false;
}
/**
 * `e` 是不是「在 process 上取一个成员」。是就返回成员名；**名字判不出来时返回 '?'**
 * （`process['o' + 'n']` 这种，调用点按默认拒绝判红）；根本不是 process 上的成员访问时返回 null
 * ——那是「别的对象上的事件注册」，本闸的射程外（头注写明，正向对照 ⑥ 钉着必须放行）。
 */
function processMemberName(e: ts.Node, aliases: Set<string>): string | null {
  const x = unwrapExpr(e);
  if (ts.isPropertyAccessExpression(x) && isProcessRef(x.expression, aliases)) return x.name.text;
  if (ts.isElementAccessExpression(x) && isProcessRef(x.expression, aliases)) return litText(x.argumentExpression) ?? '?';
  return null;
}
/**
 * 同一份文件里被绑成 process 的名字（`const p = process;` / `const q = globalThis.process;`）。走到不动点，认得出别名的别名。
 *
 * **2026-09-09 收官接力轮补两支**（各自一条语料，改前逐条实测整片零违例——钩子体压根没进审计）：
 *   · `import p from 'node:process'` / `import * as p from 'process'`（语料 Y3）；
 *   · `let p; p = process;` 这种**赋值式**别名（语料 Y1）——上一版只认变量声明。
 * 剩下那些「量具跟不住的取法」（`const { on } = process`、`process ?? …`、`[process]`、`{ p: process }`、
 * `Reflect.get(process, 'on')`、`require('process')`）不在这里认，走 checkProcessEscapes 的默认拒绝（判红）。
 */
function collectProcessAliases(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    if (!PROCESS_MODULES.has(litText(st.moduleSpecifier) ?? '')) continue;
    const c = st.importClause;
    if (c.name) names.add(c.name.text);
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) names.add(c.namedBindings.name.text);
  }
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && isProcessRef(n.initializer, names)) names.add(n.name.text);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(n.left) && isProcessRef(n.right, names)) names.add(n.left.text);
    ts.forEachChild(n, visit);
  };
  for (let was = -1; was !== names.size;) { was = names.size; visit(sf); }
  return names;
}
/** 报文里用的短文本。auditHookBody 里的 `txt` 就是它，只留一份真源。 */
const briefText = (n: ts.Node): string => n.getText().replace(/\s+/g, ' ').slice(0, 60);
/** 集合上「读出来不是句柄」的属性名。levelOf 与 checkRead 共用这一份（同一逻辑只留一处真源）。 */
const COLL_SAFE_READS = new Set(['length']);
/** Node 的 EventEmitter 注册 API 全集——`process` 上挂 'exit' 回调只可能走这五个名字。 */
const PROCESS_LISTENER_METHODS = new Set(['on', 'once', 'addListener', 'prependListener', 'prependOnceListener']);
/**
 * **签字表·一 ——「集合可以交给它」的归一化辅助**（2026-09-09 收官轮）。
 *
 * 这是「污点值当实参传出去」那条规则**唯一**的放行口，而且不是按形状放行、是按**名字＋逐字实现**放行：
 * 放行要同时满足四条——① callee 是个**裸标识符**（`obj.arr(…)` / `(0, arr)(…)` 都不算，语料 X6/X7）；
 *   **`arr?.(…)` 算**：可选调用的 callee 就是那个裸标识符本身，`?.` 只挡 nullish、调的还是签过字的同一份实现
 *   （2026-09-09 收官接力轮更正——上一版这行把 `arr?.(…)` 写进了「都不算」，与代码实际行为相反，
 *   实测 `for (const c of arr?.(children))` 放行；正向对照 ㉙ 现在把这个事实钉住）；
 * ② 名字在这张表里；③ 钩子体里没有重新声明这个名字（不许拿同名的本地函数冒充）；
 * ④ 同一份文件**模块作用域**里那条声明的实现，空白归一后**逐字**等于这里钉的文本。
 * 改一个字就得回到这张表上重新签——签字表是一本账，不是一句「这种形状看起来没事」。
 */
const SIGNED_COLL_HELPERS: ReadonlyMap<string, { impl: string; why: string }> = new Map([
  ['arr', {
    impl: '(x) => (Array.isArray(x) ? x : [x]).filter(Boolean)',
    why: '共用件自己的入参归一化：把「一个句柄 / 一个数组 / undefined」摊成数组、滤掉空洞。'
      + '实现就钉在上面这一行里——它只调 Array.isArray 与 Array.prototype.filter，不碰 ChildProcess 句柄、'
      + '不调句柄上的任何方法，也没有闭包变量。真实现自己的 `for (const c of arr(children))` 靠它放行。',
  }],
]);
/**
 * **签字表·二 ——「这个名字不是子进程句柄」**（2026-09-09 收官轮）。
 *
 * 钩子体里**从外面拿到的名字**（包住钩子那几层函数的形参、以及同文件模块作用域里的声明）
 * 一律按集合污点起步——量具看不见它们的值。要当干净的，就得在这里逐条写明理由。
 * 名字不在这张表里 ⇒ 带污点 ⇒ 一旦被调方法 / 传出去 / 读非安全属性就报违例。
 */
const SIGNED_CLEAN_NAMES: ReadonlyMap<string, string> = new Map([
  ['roots', '`registerSmokeCleanup(children, roots)` 的第二个形参＝要删的临时目录路径（字符串或字符串数组）。'
    + '共用件里它只被 `rmSync(r, …)` 用掉，从不参与子进程收尾；它不是 ChildProcess，碰它不会撞 libuv 断言。'],
  ['rmSync', "模块顶部 `import { rmSync } from 'node:fs'` 绑进来的 Node 内置函数，删目录用；不是句柄。"],
  ['arr', '模块级归一化辅助（实现逐字钉在 SIGNED_COLL_HELPERS 里），是个函数不是句柄——'
    + '它作为**值**出现时（`arr(...)` 的 callee）不许被当成污点，否则真实现自己那句当场假红。'],
]);
/** 空白归一：签字表比对实现时只忽略换行与缩进，别的一个字都不许差。 */
const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
/**
 * 同一份文件**模块作用域**里，`name` 那条声明的实现文本（`const name = <这里>`）。
 * 找不到、或不是「模块级 const/let/var 声明成一个名字」时返回 null ⇒ 签字表对不上 ⇒ 不放行。
 */
function moduleLevelInit(sf: ts.SourceFile, name: string): string | null {
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return squash(d.initializer.getText());
    }
  }
  return null;
}
/** 模块作用域里声明出来的全部名字（import / const・let・var / function / class）——它们是「从外面来的值」的另一半。 */
function moduleScopeNames(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  const addBinding = (n: ts.BindingName): void => {
    if (ts.isIdentifier(n)) { out.add(n.text); return; }
    for (const el of n.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) { for (const d of st.declarationList.declarations) addBinding(d.name); continue; }
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) { out.add(st.name.text); continue; }
    if (ts.isImportDeclaration(st) && st.importClause) {
      const c = st.importClause;
      if (c.name) out.add(c.name.text);
      if (c.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) out.add(c.namedBindings.name.text);
        else for (const el of c.namedBindings.elements) out.add(el.name.text);
      }
    }
  }
  return out;
}
/**
 * 这次出现是不是「在钩子体里声明出一个**可寻址的**新绑定」的地方（`const x`、形参 `x`、解构元素 `x`、
 * `function x` 声明、`class x` 声明）。它有两个用处：把这些名字从「从外面拿到的值」里排掉，
 * 以及判「污点值写给的那个名字是不是钩子体自己的」。
 *
 * **具名函数表达式 `const f = function x(){}` 与具名类表达式 `const f = class x {}` 的那个 x 刻意不算**：
 * 它只在自己那段函数/类体**里面**可见，在钩子体的其余地方 `x = c` 写的其实是一个**全局**——
 * 把它算成「钩子体里的名字」等于给「把句柄写出钩子体」开一条静默通路（语料 V11 钉着必须判红）。
 * 往红那一侧的代价：钩子体里另写一个 `const g = function arr(){}`、然后在别处调模块级的 `arr(children)`，
 * 签字表会把它当成被同名遮蔽了 ⇒ 假红。往红错，且那种写法本来就该改。
 */
function isDeclaredNamePos(n: ts.Identifier): boolean {
  const p = n.parent as ts.Node & { name?: ts.Node };
  if (!p || p.name !== n) return false;
  return ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)
    || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)
    // import 绑出来的名字同样是「在这里声明出一个新绑定」（2026-09-09 收官接力轮补）：不算进来的话，
    // `import p from 'node:process'` 那个 p **在自己的声明位上**就被 checkProcessEscapes 当成「把 process
    // 当值取走」判红＝假红（正向对照 ㉛ 钉着：import 别名 + 干净钩子必须放行）。
    || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportSpecifier(p);
}
/** 这次出现是不是「成员名 / 键名」位（`c.pid` 的 pid、`{ a: 1 }` 的 a）——那不是在取一个值。 */
function isMemberNamePos(n: ts.Identifier): boolean {
  const p = n.parent as ts.Node & { name?: ts.Node };
  if (!p || p.name !== n) return false;
  return ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p)
    || ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)
    || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isEnumMember(p);
}
/**
 * **审计面的默认拒绝那一半**（2026-09-09 收官接力轮补）。
 *
 * 上一版的审计面只从**调用点**认钩子：`process.<注册方法>('exit', …)`。于是「先把 process 搬到别的地方、
 * 再在那儿挂钩子」这一整族**整片看不见**——不是判红也不是放行，是钩子体压根没进审计。
 * 改前逐条实测（样本 A1..A9，全部 `auditExitHook(...) === []`）：
 *   `let p; p = process; p.on('exit', 坏钩子)`（赋值式别名）／`const { on } = process; on('exit', …)`（解构注册方法）／
 *   `import p from 'node:process'`／`const p = process ?? globalThis.process`／`const [p] = [process]`／
 *   `const p = (0, process)`／`const o = { p: process }; o.p.on(…)`／`Reflect.get(process, 'on')('exit', …)`。
 * 这九条里每一条的钩子体都在对句柄调 `.kill()`，两道闸一声不吭。
 *
 * 本函数把这一族收成**结构性**的一条：`process` 这个值**只有三个正当去处**，别的一律判红——
 *   ① `process.<成员>` / `process['<成员>']`：直接在它身上取成员（随后由 findHooks 那套逐条判）；
 *   ② `const p = process` / `let p; p = process`：绑给一个**裸名字**——量具跟得住（collectProcessAliases 走到不动点）；
 *   ③ 那两种绑定的左边本身（`p = …` 的 p）。
 * 一个我从没见过的取法（塞进数组/对象/实参/解构/三元/`??`/标签模板…）走到这里，落在 ③ 之外 ⇒ **判红**，
 * 不是「没认出来所以放过」。运行期把模块取进来的写法（`require('process')` / `await import('node:process')`）
 * 同样判红——量具跟不出它绑到了哪个名字上。
 *
 * **代价（往红那一侧，如实写）**：`typeof process !== 'undefined'`、`if (process)`、`fn(process)` 这类
 * 与挂钩子无关的写法也会判红，得改写成在 process 上取成员、或先 `const p = process`。共用件里没有这种写法。
 */
function checkProcessEscapes(sf: ts.SourceFile, aliases: Set<string>, bad: string[]): void {
  const isRef = (n: ts.Node): boolean => {
    if (ts.isIdentifier(n)) return !isDeclaredNamePos(n) && !isMemberNamePos(n) && (n.text === 'process' || aliases.has(n.text));
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return isProcessRef(n, aliases);
    return false;
  };
  const visit = (n: ts.Node): void => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && PROCESS_MODULES.has(n.text)
      && n.parent && (ts.isCallExpression(n.parent) || ts.isNewExpression(n.parent))) {
      bad.push(`源码里用运行期调用把 '${n.text}' 取了进来（${briefText(n.parent)}）——量具跟不出它绑到哪个名字上、`
        + "随后有没有在上面挂 'exit' 钩子，按默认拒绝判红。（要放行就写成 import 形式，量具跟得住。）");
    }
    if (isRef(n)) {
      let cur: ts.Node = n;
      while (cur.parent && (ts.isParenthesizedExpression(cur.parent) || ts.isNonNullExpression(cur.parent)
        || ts.isAsExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent))) cur = cur.parent;
      const p = cur.parent;
      const asReceiver = !!p && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur;
      const asAliasInit = !!p && ts.isVariableDeclaration(p) && p.initializer === cur && ts.isIdentifier(p.name);
      const asAliasAssign = !!p && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && (p.right === cur ? ts.isIdentifier(p.left) : p.left === cur);
      if (!asReceiver && !asAliasInit && !asAliasAssign) {
        bad.push(`源码里把 process（${briefText(n)}）当成一个值取走了，落点是 ${p ? briefText(p) : '（文件顶层）'}`
          + '——量具跟不出它随后被谁、以什么事件名挂钩子，按默认拒绝判红。'
          + '（只放行三种：直接取成员 `process.<成员>`、`const p = process`、`p = process`——这三种量具跟得住。）');
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
/** 包住这个节点的**每一层函数**的形参名（不含它自己的形参）——这些就是外面递进来、量具看不见的值。 */
function enclosingParamNames(node: ts.Node): Set<string> {
  const out = new Set<string>();
  const addBinding = (n: ts.BindingName): void => {
    if (ts.isIdentifier(n)) { out.add(n.text); return; }
    for (const el of n.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isArrowFunction(p)
      || ts.isMethodDeclaration(p) || ts.isConstructorDeclaration(p)) {
      for (const prm of p.parameters) addBinding(prm.name);
    }
  }
  return out;
}
/**
 * 是不是赋值运算符。用 TS 自己的 FirstAssignment..LastAssignment 区间——它把 `=` 与全部复合赋值
 * （`+=` `??=` `||=` `&&=` …）一网打尽，比手抄一份枚举可靠（手抄漏一个就是一条放行通路）。
 * 万一将来 TS 把这两个别名去掉，下面的 `?? -1` 会让区间恒为空 ⇒ 一条赋值都认不出 ⇒
 * 走的是「认不出遍历形状 / 没按 pid 发信号」那两条兜底判红，不会静默放行。
 */
function isAssignOperator(kind: ts.SyntaxKind): boolean {
  const lo = ts.SyntaxKind.FirstAssignment ?? -1;
  const hi = ts.SyntaxKind.LastAssignment ?? -1;
  return kind >= lo && kind <= hi;
}

export function auditExitHook(raw: string): string[] {
  const bad: string[] = [];
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile('exit-hook-audit.ts', raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  } catch (e) {
    return [`退出钩子的源码解析不了（${(e as Error).message}）——量具读不懂时一律判红，不靠猜。`];
  }
  // parseDiagnostics 不在 typescript 的公开 .d.ts 里，但它是 createSourceFile 一定会挂上的字段。
  // 拿不到（将来被改名）时下面这行得到空数组＝不判红，所以真正的「读不懂就判红」还有 auditHookBody
  // 里那两条兜底（认不出遍历形状、没有 process.kill(<句柄>.pid)）在守。
  const diags = (sf as ts.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics || [];
  if (diags.length) return [`退出钩子的源码有 ${diags.length} 处语法错误、解析不出 AST——量具读不懂时一律判红，不靠猜。`];

  const aliases = collectProcessAliases(sf);
  const bodies: ts.Node[] = [];
  const findHooks = (n: ts.Node): void => {
    // ⓪ **注册方法被当成「值」取下来**（`process.on.call(process, 'exit', f)` / `Reflect.apply(process.on, …)` /
    //    `const f = process.on;`）：量具跟不出它随后被谁怎么调，一律判红。直接当 callee 用的那一种不在此列。
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      const mm = processMemberName(n, aliases);
      if (mm !== null && (mm === '?' || PROCESS_LISTENER_METHODS.has(mm))) {
        const par = n.parent;
        const asCallee = !!par && (ts.isCallExpression(par) || ts.isNewExpression(par)) && unwrapExpr(par.expression) === n;
        if (!asCallee) {
          bad.push(`源码里把 process 上的事件注册方法 ${briefText(n)} 当成值取了下来（不是直接调用）`
            + '——量具跟不出它随后被谁、以什么事件名调用，按默认拒绝判红。');
        }
      }
    }
    if (ts.isCallExpression(n)) {
      // 审计面入口的早退，逐条署名（见头注「提前放行逐条署名」）：
      const m = processMemberName(n.expression, aliases);
      if (m === null) {
        /* ①「根本不是 process 上的调用」：bus.on / hub.bus.on / c.once('exit') ——本闸的射程就只有 process
              上的注册（正向对照 ⑥ 钉着必须放行）。放行是安全的：这一支不放行就等于把「别的对象上任何
              叫 on 的方法」都拖进来审，那不是这道闸在判的事。 */
      } else if (m !== '?' && !PROCESS_LISTENER_METHODS.has(m)) {
        // ② process 上**可判定**、且不在 Node 事件注册 API 全集里的方法：`process.kill(…)` / `process.exit(…)` /
        //    `process.cwd()`。认得出它不是在挂事件。**默认拒绝那一侧留着**：这次调用要是同时带着一个
        //    可判定的 'exit' 字面量和一个就地写的函数，那它看起来就是在挂 exit 回调、只是方法名量具不认识
        //    ⇒ 判红，别让「换个没听过的注册方法名」成为一条静默通路。
        const hasExit = n.arguments.some((a) => litText(a) === 'exit');
        const hasFn = n.arguments.some((a) => { const u = unwrapExpr(a); return ts.isArrowFunction(u) || ts.isFunctionExpression(u); });
        if (hasExit && hasFn) {
          bad.push(`process 上用量具不认识的方法 .${m}(…) 挂了一个带 'exit' 字面量和就地函数的调用`
            + '——看起来是在挂退出钩子，量具判不出，按默认拒绝判红。');
        }
      } else {
        const ev = litText(n.arguments[0]);
        if (ev === null) {
          // ③ 事件名**判不出来**（`process.on(...['exit', fn])` 的 SpreadElement、`process.on('ex'+'it', fn)`、
          //    变量名）：判不出来就不许放行——上一版这里静默略过，两种写法整片看不见（实测双绿）。
          bad.push(`process 上挂了一个事件注册，但事件名 ${n.arguments[0] ? n.arguments[0].getText().replace(/\s+/g, ' ').slice(0, 40) : '（一个实参都没有）'} 判不出来`
            + '——量具判不出这是不是 exit 钩子，按默认拒绝判红。（要放行就把事件名写成字面量。）');
        } else if (ev !== 'exit') {
          /* ④ 事件名可判定、但不是 exit：`process.on('beforeExit'|'SIGINT', …)`。这是头注写明的射程
                （正向对照 ④/⑫ 钉着必须放行）：那两个事件跑在 libuv 还健康的时候，碰句柄不撞 uv 断言。
                可判定＝量具确实看清了它不是 exit 钩子，不是「没看见」。 */
        } else if (m === '?') {
          // ⑤ 事件名是 exit、但**方法名**判不出来（`process['o' + 'n']('exit', …)`）：同上，不许放行。
          bad.push("process 上用判不出名字的下标挂了一个 'exit' 事件注册（`process[<算出来的名字>]('exit', …)`）"
            + '——量具判不出注册的是不是事件注册方法，按默认拒绝判红。');
        } else {
          // 走到这里＝确认是 `process.<on|once|addListener|prependListener|prependOnceListener>('exit', …)`
          //（含 `process['on']` / `globalThis.process.on` / 别名写法）。整个函数节点入账（形参也要一起审）。
          const fn = n.arguments[1];
          if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) bodies.push(fn);
          else bad.push(`process.${m}('exit', …) 的第二个实参不是就地写的函数——量具跟不进那个钩子体，按默认拒绝判红。`);
        }
      }
    }
    ts.forEachChild(n, findHooks);
  };
  findHooks(sf);
  // 审计面的另一半：把 process 搬到量具跟不住的地方（再在那儿挂钩子）一律判红，见 checkProcessEscapes 头注。
  checkProcessEscapes(sf, aliases, bad);
  if (!bodies.length && !bad.length) {
    return ["共用件里已经没有 process.on('exit') 兜底钩子了——异常路径会留下僵进程与临时目录。"];
  }
  for (const body of bodies) auditHookBody(body, bad, aliases, sf);
  return bad;
}

function auditHookBody(hookFn: ts.Node, bad: string[], aliases: Set<string>, sf: ts.SourceFile): void {
  const taint = new Map<string, HandleTaint>();
  const reported = new Set<ts.Node>(); // 已经作为「调用 receiver」报过的属性访问，别再按「读属性」报第二遍
  let sawElement = false;
  let sawPidKill = false;
  const txt = briefText;
  /**
   * **污点源就在这里定死**（2026-09-09 收官轮重写）。
   *
   * 钩子体里的名字分三类，逐类交代，没有第四类：
   *   · 钩子体**自己声明**出来的（`const`/`let`/形参/解构元素/`function`/`class`/具名函数与类表达式）
   *     —— 值是量具自己跟出来的，污点由 `taint` 表说了算；
   *   · 钩子体**从外面拿到**的（包住钩子那几层函数的形参、以及同文件模块作用域里的声明）
   *     —— 量具看不见它们的值，**一律按集合污点起步**，除非名字在 `SIGNED_CLEAN_NAMES` 里签过字；
   *   · 哪儿都没声明过的裸名字（`Object` / `Reflect` / `console`）—— 那是全局对象上的东西，
   *     不可能是调用方递进来的子进程句柄，按干净算（这一条写进头注事实清单）。
   *
   * 上一版的污点源只有一条**名字启发式**（名字里含 children 才算集合）：钩子多收一个形参
   * `procs`、在钩子体里 `for (const z of procs) z.kill()`，两条兜底都被正经 for-of 喂饱之后
   * 整份零违例（实测 GREEN）。那不是「认出来它干净」，是「没认出来它是什么」。
   */
  const declaredInBody = new Set<string>();
  const collectDecls = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) { if (isDeclaredNamePos(n)) declaredInBody.add(n.text); return; }
    ts.forEachChild(n, collectDecls);
  };
  collectDecls(hookFn);
  const fromOutside = new Set<string>([...enclosingParamNames(hookFn), ...moduleScopeNames(sf)]);
  const collectFree = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      if (!isDeclaredNamePos(n) && !isMemberNamePos(n) && !declaredInBody.has(n.text)
        && fromOutside.has(n.text) && !SIGNED_CLEAN_NAMES.has(n.text)) taint.set(n.text, 'coll');
      return;
    }
    ts.forEachChild(n, collectFree);
  };
  collectFree(hookFn);
  /**
   * 这个 callee 是不是**签过字的归一化辅助**（`SIGNED_COLL_HELPERS`）。四条同时成立才算：
   * 裸标识符 / 名字在表里 / 钩子体里没被重新声明（不许拿同名本地函数冒充）/ 模块级实现逐字对得上。
   * 这是「污点值当实参传出去」唯一的放行口，且它是一本**账**：对不上就不是它，一律判红。
   */
  const signedHelperCallee = (calleeExpr: ts.Node): boolean => {
    const id = unwrapExpr(calleeExpr);
    if (!ts.isIdentifier(id)) return false;
    const signed = SIGNED_COLL_HELPERS.get(id.text);
    if (!signed || declaredInBody.has(id.text)) return false;
    return moduleLevelInit(sf, id.text) === squash(signed.impl);
  };
  const unwrap = unwrapExpr;
  /** 两级污点取更严的一侧：ELEMENT 比 COLLECTION 严（它多受「作实参传出去也违例」那一条管着）。 */
  const worse = (a: HandleTaint | null, b: HandleTaint | null): HandleTaint | null =>
    (a === 'elem' || b === 'elem') ? 'elem' : (a || b || null);
  /**
   * 这个表达式的污点级别（纯查询，不报违例）。
   *
   * **默认拒绝在这里**（2026-09-08 第四轮返工）：上一版对任何没写进 if 链的节点一律 `return null`
   * ＝无污点＝放行，于是 `(0, c).kill()`（离 B2 只差 4 个字符）、`{ h: c }`、`h ||= c`、`new Killer(c)`
   * …… 九种整份零违例。现在函数体里每一处 `return null` 都是一条**显式白名单**（写明「这种形状确实
   * 把污点洗掉了」），认不出来的形状一律走函数末尾那段**兜底**：只要任一子节点带污点，
   * 就按更严的一侧把污点带出去。也就是说——**一个我从没见过的写法走到这里，会被判带污点**，
   * 而带污点的值一旦被调方法 / 传出去 / 写给非局部标识符 / return / throw，就是违例。
   */
  const levelOf = (node: ts.Node | undefined): HandleTaint | null => {
    if (!node) return null;
    const e = unwrap(node);
    // 白名单①（基准）：标识符。查绑定表；没绑过的名字里含 children ⇒ 集合，其余干净。
    // **这是全函数唯一一处「凭什么算干净」的源头**——别处的干净都是从这里传上去的。
    if (ts.isIdentifier(e)) return taint.get(e.text) || (/children/i.test(e.text) ? 'coll' : null);
    if (ts.isPropertyAccessExpression(e)) {
      const base = levelOf(e.expression);
      // 白名单②：句柄上读那四个静态名、集合上读 .length —— 读出来的是数字/布尔，不是句柄。
      if (base === 'elem') return HANDLE_SAFE_READS.has(e.name.text) ? null : 'elem';
      if (base === 'coll') return COLL_SAFE_READS.has(e.name.text) ? null : 'coll';
      return null; // 白名单③：receiver 干净 ⇒ 从它身上读出来的东西干净。
    }
    if (ts.isElementAccessExpression(e)) {
      // 白名单④：`children[i]` ＝遍历取元素，取出来的是 ELEMENT（不是「集合的一个非 length 属性」）。
      // 没有这一条，正向对照 GOOD2（`children[0].pid`）会被兜底判成「读集合的非 length 属性」＝假红。
      // 下标本身也可能是污点值（`reg[c]`），一并按更严的一侧带出去。
      return worse(levelOf(e.expression) ? 'elem' : null, levelOf(e.argumentExpression));
    }
    // ── 兜底·默认拒绝（**这就是「未识别」那一支**）────────────────────────────────
    // 走到这里＝**这个写法判据从没见过**：逗号表达式、对象字面量、模板串、`new`、复合赋值、
    // 数组字面量、三元、箭头函数体…… 一律**不放行**——把子节点扫一遍，任一带污点就按更严的一侧
    // （ELEMENT 严于 COLLECTION）把污点带出去。带污点的值一旦被调方法 / 当实参传出去 /
    // 写给非局部标识符 / return / throw，就是违例。
    // 上一版这里写的是 `return null`（＝无污点＝放行），于是 R1..R9 九种整份零违例。
    // 名字位的标识符（属性名 / 形参名 / 声明名）跳过——它们不是取值的地方，不跳的话
    // `{ children: 1 }` 这种**键名**会被上面那条名字启发式误当成集合（往假红的方向错）。
    // 唯一的例外是**简写属性** `{ c }`：那里名字就是值，跳了它 R4 当场掉绿（实测过）。
    let acc: HandleTaint | null = null;
    ts.forEachChild(e, (ch) => {
      if (ts.isIdentifier(ch) && !ts.isShorthandPropertyAssignment(e) && (e as ts.Node & { name?: ts.Node }).name === ch) return;
      acc = worse(acc, levelOf(ch));
    });
    return acc;
  };
  const isPidRead = (n: ts.Node | undefined): boolean => {
    if (!n) return false;
    const e = unwrap(n);
    return ts.isPropertyAccessExpression(e) && e.name.text === 'pid' && levelOf(e.expression) === 'elem';
  };
  /** 把一个绑定形状（标识符 / 数组解构 / 对象解构）按给定污点级别绑上。 */
  const bind = (name: ts.BindingName, level: HandleTaint | null, from: string): void => {
    if (!level) return;
    if (ts.isIdentifier(name)) { taint.set(name.text, level); if (level === 'elem') sawElement = true; return; }
    if (ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) if (!ts.isOmittedExpression(el)) bind(el.name, 'elem', from);
      return;
    }
    for (const el of name.elements) {
      const pn = el.propertyName ? el.propertyName.getText() : (ts.isIdentifier(el.name) ? el.name.text : '?');
      if (level === 'elem' && !HANDLE_SAFE_READS.has(pn)) {
        bad.push(`退出钩子里从子进程句柄 ${from} 上解构出 .${pn}——不在放行属性名单里（${[...HANDLE_SAFE_READS].join('/')}），拿到子对象就能接着调方法。`);
        bind(el.name, 'elem', from);
      } else if (level === 'coll') bind(el.name, 'elem', from);
    }
  };
  /**
   * 解构里的**默认值**也能把句柄带出来：`const [x = c] = []` / `const { z: y = c } = {}` /
   * `({ z = c }) => …`。walk 走到 VariableDeclaration / Parameter 就早退了，绑定模式内部
   * 那几个 BindingElement 的 initializer 谁也没看——2026-09-08 第四轮返工实测两条都放行（语料 R13/R14）。
   */
  const bindPatternDefaults = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) return; // 光秃秃一个名字里没有能求值的地方（默认值与计算键都只长在绑定模式上）
    for (const el of name.elements) {
      if (ts.isOmittedExpression(el)) continue; // 数组洞 `[, y]`：那个位置没有绑定、也没有表达式
      // **计算键** `const { [c.kill()]: z } = {}` / `({ [c.disconnect()]: z }) => …`：方括号里那句是**真会跑**的
      // 表达式，句柄就从这条缝里被碰。walk 走到 VariableDeclaration / Parameter 就早退了，`n.name` 里的
      // 计算键谁也没走——2026-09-08 第五轮返工实测：AST 判据一条违例都不报，全靠铁律 0 留着的旧正则捡漏，
      // 把载荷换成 `c.disconnect()`（不含字面 kill）之后闸与行为测试双绿。
      if (el.propertyName && ts.isComputedPropertyName(el.propertyName)) walk(el.propertyName.expression);
      if (el.initializer) { walk(el.initializer); bind(el.name, levelOf(el.initializer), txt(el.initializer)); }
      bindPatternDefaults(el.name);
    }
  };
  const checkRead = (n: ts.PropertyAccessExpression | ts.ElementAccessExpression): void => {
    if (reported.has(n)) return;
    const base = levelOf(n.expression);
    if (!base) return;
    if (ts.isElementAccessExpression(n)) {
      if (base === 'coll') { sawElement = true; return; } // children[i]＝遍历取元素，允许
      bad.push(`退出钩子里用下标从子进程句柄 ${txt(n.expression)} 上取 [${txt(n.argumentExpression)}]——量具看不出取的是不是方法，按默认拒绝判红。`);
      return;
    }
    if (base === 'elem' && !HANDLE_SAFE_READS.has(n.name.text)) {
      bad.push(`退出钩子里读了子进程句柄 ${txt(n.expression)} 的 .${n.name.text}——不在放行属性名单里（${[...HANDLE_SAFE_READS].join('/')}），拿到子对象就能接着调方法。`);
    } else if (base === 'coll' && !COLL_SAFE_READS.has(n.name.text)) {
      bad.push(`退出钩子里读了量具看不见内容的外来值/集合 ${txt(n.expression)} 的 .${n.name.text}——集合上只放行读 .length，其余按默认拒绝判红。`);
    }
  };
  /**
   * 调用面（**调用形状归一到这一处**）。`new X(c)` 与 `f(c)` 同待遇（2026-09-08 第四轮返工补，语料 R8）；
   * **标签模板 ``tag`${c}` `` 也走这里**（第五轮返工补，见 checkTagged）——上一版只分发
   * CallExpression / NewExpression，`TaggedTemplateExpression` 既不是这两种、根又长在 `.tag` 上
   * （压根没有 `.expression`），于是「ELEMENT 作实参传出去一律违例」那条规则对它**从不执行**。
   * @param n          这次调用的整个节点（storedName / resultIsUsed 要看它的 parent）
   * @param calleeExpr 被调的那个东西（CallExpression 的 `.expression` / 标签模板的 `.tag`）
   * @param args       实参（标签模板＝每个 `${}` 里的表达式：那才是真交出去的值）
   */
  const checkCallLike = (calleeExpr: ts.Node, args: readonly ts.Node[]): void => {
    const callee = unwrap(calleeExpr);
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const recv = levelOf(callee.expression);
      if (recv) {
        reported.add(callee);
        const m = ts.isPropertyAccessExpression(callee) ? `.${callee.name.text}` : `[${txt(callee.argumentExpression)}]`;
        bad.push(recv === 'elem'
          ? `退出钩子里对子进程句柄 ${txt(callee.expression)} 调了方法 ${m}()——libuv 已开始拆台时碰句柄会撞 uv 断言（Windows 上 0xC0000409）。只许 process.kill(<句柄>.pid)。`
          : `退出钩子里对量具看不见内容的外来值/集合 ${txt(callee.expression)} 调了方法 ${m}()——回调里拿到的就是句柄，量具跟不进去，按默认拒绝判红：只许 for…of 取出来再 process.kill(<句柄>.pid)。`);
        // 回调形参按元素污点绑上，回调体里的 x.kill() 也点得出来
        for (const a of args) {
          const f = unwrap(a);
          if ((ts.isArrowFunction(f) || ts.isFunctionExpression(f)) && f.parameters[0]) bind(f.parameters[0].name, 'elem', txt(callee.expression));
        }
      }
    } else if (levelOf(callee)) {
      // 上一版这里写的是 `ts.isIdentifier(callee) && levelOf(callee)`——`(0, c)()` 这种非标识符
      // 的污点被调都走不进来。改成只看污点级别，形状不限。
      bad.push(`退出钩子里把污点值 ${txt(callee)} 当函数/构造器调了——量具跟不出它是什么，按默认拒绝判红。`);
    }
    // **污点值当实参传出钩子体：一律违例。**（2026-09-09 收官轮）
    // 唯一放行口是**签字表**：callee 是 SIGNED_COLL_HELPERS 里签过字的裸名字、且模块级实现逐字对得上，
    // 集合才许交给它（`arr(children)` 就是真实现自己的写法）。句柄（ELEMENT）连签字表也不放行。
    //
    // 上一版这里放行的条件是「这次调用的返回值落在一个随后继续受审的地方」（resultReceipt + 可达性分析）。
    // 那是一条**按形状猜**的路：判据认不出的形状 ⇒ 落进「算它被读到了」⇒ 放行。复核逐轮从这条缝里挖出
    // 一批批静默（`const [] = qn(children)`、`switch (0)` 的死 case、`let g; g = () => d.length`、
    // `{ m() { … } }`、具名函数表达式遮蔽……），补一族又冒一族。收官轮把这条路整条拆掉：
    // 「量具跟不进那个函数」是**事实**，跟返回值怎么接毫无关系——要放行就得有人在签字表上写明理由。
    for (const a of args) {
      const target = ts.isSpreadElement(a) ? a.expression : a;
      const lv = levelOf(target);
      if (!lv) continue;
      if (lv === 'coll' && signedHelperCallee(calleeExpr)) continue; // 签过字的归一化辅助：见 SIGNED_COLL_HELPERS
      bad.push(lv === 'elem'
        ? `退出钩子里把子进程句柄 ${txt(target)} 当实参交给了 ${txt(calleeExpr)}(…)——量具跟不进那个函数，按默认拒绝判红。`
        : `退出钩子里把量具看不见内容的外来值/集合 ${txt(target)} 当实参交给了 ${txt(calleeExpr)}(…)——量具跟不进那个函数，`
          + '它在里面拿到的就是句柄，按默认拒绝判红：只许 for…of 取出来再 process.kill(<句柄>.pid)，'
          + '或者把那个归一化辅助连同实现逐字签进 SIGNED_COLL_HELPERS。');
    }
    if (processMemberName(callee, aliases) === 'kill' && isPidRead(args[0])) sawPidKill = true;
  };
  const checkCall = (n: ts.CallExpression | ts.NewExpression): void =>
    checkCallLike(n.expression, n.arguments ? [...n.arguments] : []);
  /**
   * **标签模板** ``qn`${c}` ``（2026-09-08 第五轮返工补·复核跨两张卡点名的同一处通病）。
   * 它不是 CallExpression、也不是 NewExpression，根长在 **`.tag`** 上、压根没有 `.expression`，
   * 所以上一版 `walk` 里那句 `if (ts.isCallExpression(n) || ts.isNewExpression(n)) checkCall(n)`
   * 两个都不命中 ⇒ `checkCall` 整条不跑 ⇒ 「以污点值为 receiver 的调用违例」「ELEMENT 作实参传出去
   * 一律违例」这两条规则**对这种形状从不执行**。而标签函数拿到的是**真 ChildProcess 对象**
   * （`` qn`${c}` `` 里 qn 收到的第二个实参就是 c 本身，不是它的字符串），一句 `c.kill()` 就是当年
   * 0xC0000409 的原形——端到端实测：把 ``for (const c of arr(children)) { qn`${c}`; }`` 注进真的
   * `_smoke-teardown.mjs`，闸 **1/1 pass exit 0**（样本 V4）。
   * 语义映射：`tag` 当 callee、每个 `${}` 里的表达式当实参——与 `qn(c)` 判定完全一致。
   * 头注「已知认不出」里给模板串开的那个口子（「只做字符串转换、不碰 libuv 句柄」）只对**无标签**
   * 模板串成立，那句话本轮已一并更正。
   */
  const checkTagged = (n: ts.TaggedTemplateExpression): void =>
    checkCallLike(n.tag, ts.isTemplateExpression(n.template) ? n.template.templateSpans.map((s) => s.expression) : []);

  /**
   * **消费位签字表**（2026-09-09 收官接力轮补·这一条才是「不带括号的调用」那一族的结构性收口）。
   *
   * 前面几版把「污点值被怎么用」拆在一张**分发表**里（调用 / 读属性 / 赋值 / return / throw / for-of…），
   * 分发表里没有的语法位置就什么都不判——`for (const y of c)`、`[...c]`、`for (const k in c)`、
   * `@c class K {}`、`yield c` 都是这么穿过去的（每一种都在污点值上隐式调了一次方法，写法上却看不见括号）。
   * 一族一族补是补不完的：把这四种补上，`await c`、`{ [c]: 1 }`、`class K { f = c }` 又在外面等着。
   *
   * 所以这里把它翻过来：**污点值只许出现在下面签过字的消费位上，落在表外一律判红**。
   *   · `JUDGED`——这几种位置各自**已经有一条规则在审**（读属性 / 调用 / 实参 / 赋值 / 绑定 / 遍历 /
   *     return / throw / 装饰器 / 展开），在这里放行不是不判，是「别报第二遍」；
   *   · `READ_ONLY`——只读不动的位置（`void c`、光秃秃一句 `c;`、`if (c)`、`switch (c)`、`for(;c;)`）：
   *     读一个名字不碰句柄、值也没交出去，污点照样留在表里，后面真碰它时才报；
   *   · `CARRIER`——装进容器 / 做转换的位置（对象字面量的值位、数组元素、三元的两枝、非赋值的二元运算、
   *     模板串的插值、一元运算、函数/类表达式体）：污点由 `levelOf` 的兜底继续带着走，**容器自己**
   *     到了消费位时再判。**每一种 CARRIER 都同时在下面的「要检查的节点种类」里**，
   *     所以容器不会因为「只检查标识符」而漏掉自己的消费位——这两张表是配套的。
   * 今天判红的表外位置（实测）：`yield c`、`await c`、`{ [c]: 1 }` 的计算键、`class K { f = c }`、
   * `export default c`。一个我从没见过的语法位置走到这里，落在三张表之外 ⇒ 判红。
   */
  const CARRIER = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.ObjectLiteralExpression, ts.SyntaxKind.ArrayLiteralExpression,
    ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.BinaryExpression,
    ts.SyntaxKind.TemplateExpression, ts.SyntaxKind.ArrowFunction,
    ts.SyntaxKind.FunctionExpression, ts.SyntaxKind.ClassExpression,
    ts.SyntaxKind.PrefixUnaryExpression, ts.SyntaxKind.PostfixUnaryExpression,
    ts.SyntaxKind.TypeOfExpression, ts.SyntaxKind.VoidExpression,
  ]);
  const CONSUME_SIGNED = new Set<ts.SyntaxKind>([
    // JUDGED：各有一条规则在审（台账 ②③④⑨⑮⑯⑰ 与 walk 的赋值 / return / throw 分支）
    ts.SyntaxKind.PropertyAccessExpression, ts.SyntaxKind.ElementAccessExpression,
    ts.SyntaxKind.CallExpression, ts.SyntaxKind.NewExpression, ts.SyntaxKind.TaggedTemplateExpression,
    ts.SyntaxKind.Decorator, ts.SyntaxKind.SpreadElement, ts.SyntaxKind.SpreadAssignment,
    ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.Parameter, ts.SyntaxKind.BindingElement,
    ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.ForInStatement,
    ts.SyntaxKind.ReturnStatement, ts.SyntaxKind.ThrowStatement,
    // READ_ONLY：读一下、不交出去
    ts.SyntaxKind.ExpressionStatement, ts.SyntaxKind.IfStatement, ts.SyntaxKind.WhileStatement,
    ts.SyntaxKind.DoStatement, ts.SyntaxKind.ForStatement, ts.SyntaxKind.SwitchStatement,
    ts.SyntaxKind.CaseClause,
    // CARRIER 的两种「容器成员位」（容器本身在 CARRIER 里）
    ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ShorthandPropertyAssignment, ts.SyntaxKind.TemplateSpan,
    ...CARRIER,
  ]);
  /** 要检查消费位的节点种类＝标识符 + 取成员 + 调用面 + **每一种 CARRIER**（两张表配套，见上面头注）。 */
  const consumeChecked = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.Identifier, ts.SyntaxKind.PropertyAccessExpression, ts.SyntaxKind.ElementAccessExpression,
    ts.SyntaxKind.CallExpression, ts.SyntaxKind.NewExpression, ts.SyntaxKind.TaggedTemplateExpression,
    ...CARRIER,
  ]);
  const consumeSeen = new Set<ts.Node>();
  const checkConsumption = (n: ts.Node): void => {
    if (consumeSeen.has(n) || !consumeChecked.has(n.kind) || !levelOf(n)) return;
    consumeSeen.add(n);
    let cur: ts.Node = n;
    while (cur.parent && (ts.isParenthesizedExpression(cur.parent) || ts.isNonNullExpression(cur.parent)
      || ts.isAsExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent))) cur = cur.parent;
    const p = cur.parent;
    // BinaryExpression 整类签的是「转换 / 比较」（`c + ''`、`c === x`）。**`instanceof` 与 `in` 的右边**
    // 是例外：那两个运算会去调右操作数上的 `[Symbol.hasInstance]` / 走它的属性查找，
    // 与「不带括号的调用」是同一件事，从签字里挖掉（2026-09-09 收官接力轮自查打出来的，改前 GREEN）。
    const rhsOfLookup = !!p && ts.isBinaryExpression(p) && p.right === cur
      && (p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword || p.operatorToken.kind === ts.SyntaxKind.InKeyword);
    if (!p || (CONSUME_SIGNED.has(p.kind) && !rhsOfLookup)) return;
    bad.push(`退出钩子里把子进程句柄/集合 ${txt(n)} 放进了一个判据没签过字的位置（${ts.SyntaxKind[p.kind]}：${txt(p)}）`
      + '——量具认不出这个位置会对它做什么（隐式调方法、交出去、还是只读一下），按默认拒绝判红。');
  };

  const walk = (n: ts.Node): void => {
    checkConsumption(n);
    if (ts.isForOfStatement(n)) {
      walk(n.expression);
      const lvl = levelOf(n.expression);
      // **拿句柄本身当遍历源**（`for (const y of c)`）：那会去调 `c[Symbol.iterator]()` ——以污点值为
      // receiver 的一次调用，只是写法上看不见括号。上一版这里把它与「遍历集合」同等对待、静默绑出元素
      // （2026-09-09 收官接力轮实测 GREEN，样本 Y10）。集合当遍历源才是正当写法。
      if (lvl === 'elem') {
        bad.push(`退出钩子把子进程句柄 ${txt(n.expression)} 当成了 for…of 的遍历源——那是在句柄上调 [Symbol.iterator]()，`
          + '与直接调它的方法同类，按默认拒绝判红。');
      }
      if (ts.isVariableDeclarationList(n.initializer)) {
        for (const d of n.initializer.declarations) {
          if (lvl) bind(d.name, 'elem', txt(n.expression));
          // 绑定模式里的默认值与计算键同样要走一遍（`for (const [q = h.kill()] of …)`：上一版这里
          // 一次都没调 bindPatternDefaults，R20 那条判据在 for-of 头里整条失效，实测放行）。
          bindPatternDefaults(d.name);
        }
      } else if (ts.isIdentifier(n.initializer)) {
        // 循环变量是个已有的名字（`let d; for (d of …)`）：**必须是钩子体里声明出来的**那一个绑定，
        // 量具才跟得住它随后被谁碰。是模块级 / 外层函数的名字时句柄就流出了钩子体 ⇒ 判红（2026-09-09 收官轮补）。
        if (lvl) {
          if (declaredInBody.has(n.initializer.text)) { taint.set(n.initializer.text, 'elem'); sawElement = true; }
          else {
            bad.push(`退出钩子的 for…of 把循环变量写成了钩子体外的名字 ${txt(n.initializer)}，遍历的又是带污点的外来值/集合 ${txt(n.expression)}`
              + '——句柄被写进量具跟不住的地方，按默认拒绝判红。');
          }
        }
      } else {
        // **循环变量是别的形状**（`for (obj.x of …)`、`for ([a] of …)`、`for ({ y: o.w } of …)`）：
        // 上一版这里既不绑也不 walk，什么都不看＝整条链在进兜底之前就断了。那正是当年出事的原形
        // （`for (obj.x of arr(children)) {}` 之后 `obj.x.kill()`，2026-09-08 第五轮返工实测闸与行为测试双绿）。
        // 现在：遍历源带污点 ⇒ 判红（量具跟不出这个循环变量之后被谁碰）；遍历源干净 ⇒ 循环变量拿不到句柄，
        // 照常往下 walk（`for (obj.x of cleanArr)` 不该假红）。
        walk(n.initializer);
        if (lvl) {
          bad.push(`退出钩子的 for…of 把循环变量写成了 ${txt(n.initializer)}（不是声明出来的名字），遍历的又是带污点的外来值/集合 ${txt(n.expression)}`
            + '——句柄被写进量具跟不住的地方，按默认拒绝判红：只许 `for (const <名字> of …)` 取出来再 process.kill(<句柄>.pid)。');
        }
      }
      walk(n.statement);
      return;
    }
    // **for…in 的枚举源带污点**（`for (const k in c)` / `for (const k in children)`）：量具认不出随后拿这些
    // 键去干什么（`c[k]()` 只有在写出来时才被 checkRead 接住，写在别处就跟丢了）。退出钩子里没有正当理由
    // 去枚举句柄/外来集合的键，按默认拒绝判红（2026-09-09 收官接力轮补，样本 Y12；上一版 walk 里没有这一支，
    // 实测 GREEN）。枚举**干净**对象（签过字的 `roots`、全局对象上的东西）照旧放行，正向对照 ㉚ 钉着。
    if (ts.isForInStatement(n)) {
      walk(n.expression);
      if (levelOf(n.expression)) {
        bad.push(`退出钩子拿带污点的外来值/集合 ${txt(n.expression)} 当了 for…in 的枚举源`
          + '——量具认不出随后拿这些键去做什么，按默认拒绝判红。');
      }
      walk(n.initializer);
      walk(n.statement);
      return;
    }
    // **把句柄展开进数组字面量**（`[...c]`）：与 for-of 同一件事，展开会调 `c[Symbol.iterator]()`。
    // 调用实参位上的展开由 checkCallLike 管（语料 Q10），这里管的是数组字面量里的那一种
    //（2026-09-09 收官接力轮补，样本 Y11；上一版实测 GREEN）。
    if (ts.isSpreadElement(n) && n.parent && ts.isArrayLiteralExpression(n.parent) && levelOf(n.expression) === 'elem') {
      bad.push(`退出钩子里把子进程句柄 ${txt(n.expression)} 展开进了数组字面量——展开是在句柄上调 [Symbol.iterator]()，按默认拒绝判红。`);
    }
    // **装饰器就是一次调用**（`@c class K {}` ＝ `c(K)`）。它既不是 CallExpression 也不是 NewExpression，
    // 分发表两个都不命中 ⇒ 「把污点值当函数调」那条对它从不执行（2026-09-09 收官接力轮补，样本 Y13，改前 GREEN）。
    // 装饰器本身写成调用（`@c.foo()`）时那次调用照常被 walk 接住，别在这儿报第二遍。
    if (ts.isDecorator(n) && !ts.isCallExpression(unwrap(n.expression))) checkCallLike(n.expression, []);
    if (ts.isVariableDeclaration(n) && n.initializer) {
      walk(n.initializer);
      bind(n.name, levelOf(n.initializer), txt(n.initializer));
      bindPatternDefaults(n.name);
      return;
    }
    // 形参的默认值：`const g = (x = c) => x.kill()` 把句柄从默认值那条缝里带进闭包
    // （2026-09-08 第四轮返工补，语料 R7；上一版只在 checkCall 里给回调形参绑过污点）。
    if (ts.isParameter(n)) {
      if (n.initializer) { walk(n.initializer); bind(n.name, levelOf(n.initializer), txt(n.initializer)); }
      bindPatternDefaults(n.name);
      return;
    }
    // 赋值：不只 `=`。`h ||= c` / `h ??= c` / `h += c` 这些复合赋值同样把污点带过去
    // （2026-09-08 第四轮返工补，语料 R6/R11；上一版只认 EqualsToken）。
    if (ts.isBinaryExpression(n) && isAssignOperator(n.operatorToken.kind)) {
      walk(n.right);
      const pure = n.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      // 复合赋值读了左边的旧值：旧污点也要并进来（`h` 本来是句柄、`h ||= 别的` 之后照样按句柄算）。
      const lvl = pure ? levelOf(n.right) : worse(levelOf(n.right), levelOf(n.left));
      const lhs = unwrap(n.left);
      // 落脚点必须是**钩子体里声明出来的**一个名字：那样它才继续在 taint 表里受审。
      // 写给成员路径 / 下标 / 解构模式、或者写给模块级·外层函数的名字（`stash = c`，钩子体外还看得见它）
      // ⇒ 句柄流出了量具的射程，判红（「体外的名字」这一支是 2026-09-09 收官轮补的）。
      if (lvl && ts.isIdentifier(lhs) && declaredInBody.has(lhs.text)) { taint.set(lhs.text, lvl); if (lvl === 'elem') sawElement = true; }
      else if (lvl) bad.push(`退出钩子里把子进程句柄/集合 ${txt(n.right)} 写给了 ${txt(n.left)}——量具跟不出它之后被谁碰，按默认拒绝判红。`);
      else walk(n.left);
      return;
    }
    if (ts.isReturnStatement(n) && n.expression && levelOf(n.expression)) {
      bad.push(`退出钩子把子进程句柄/集合 ${txt(n.expression)} return 出去了——量具跟不出它之后被谁碰，按默认拒绝判红。`);
    }
    // throw 与 return 同待遇（2026-09-08 第四轮返工补，语料 R9）：句柄被抛出钩子体，之后谁碰它量具都跟不出。
    if (ts.isThrowStatement(n) && n.expression && levelOf(n.expression)) {
      bad.push(`退出钩子把子进程句柄/集合 ${txt(n.expression)} throw 出去了——量具跟不出它之后被谁碰，按默认拒绝判红。`);
    }
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) checkCall(n);
    else if (ts.isTaggedTemplateExpression(n)) checkTagged(n); // 标签模板＝调用（根在 .tag 上）
    else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) checkRead(n);
    ts.forEachChild(n, walk);
  };
  walk(hookFn);

  if (!sawElement) bad.push('退出钩子里认不出「从 children 里取出子进程句柄」的形状——量具判不了它碰没碰句柄，按默认拒绝判红。');
  if (!sawPidKill) {
    bad.push('退出钩子里没有 process.kill(<子进程句柄>.pid …) ——兜底不按子进程 pid 发信号，子进程会留成僵进程。'
      + '（process.kill(0) 是杀掉整个进程组含自己、process.kill(process.pid) 是自杀、字符串里出现的 "process.kill(" 更不算。）');
  }
}
