/**
 * 回归门禁·第一片（需求文档 21 篇 §4）：把已人工核实的"血泪铁律"行为钉成可执行断言，
 * 谁日后把它改坏了，跑一次 `npm test` 就立刻红——防"静默回归"。
 *
 * 设计原则：
 *  - 零新依赖：用 Node 内置 `node:test`，经已有的 tsx 直接跑 TS 源码（净室零依赖一脉相承）。
 *  - 纯函数 + 临时目录：不碰运行中的产品、不需重启、可反复跑、跑完自清，最安全那一类改动。
 *  - 放在 src 之外的 test/：不进生产构建（tsconfig include 只含 src），dist 保持干净。
 *
 * 运行：在 apps/backend 下 `npm test`（或 `npx tsx --test test/regression.test.ts`）。
 */
// T51（2026-09-03）：原 regression.test.ts 按域拆分，本文件承载其文件头 import 区与全部顶层共享 helper——
// helper 逐字搬移、本体一字未改（仅按需补 export 供各域文件 import）。路径相对 test/ 目录，解析不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process'; // 依赖对账门禁跑 scripts 用（非 shell）
// P9（2026-09-07）：下面 17 个 read*Src() 的文件清单不再手抄在这里，改由 _source-families.mjs 按
// 「代码图上的事实」算出来（再导出闭包自动并入，同目录唯一入边只报不并）。签名与返回值形态一字未改，
// 494 处调用点零改动；base 清单逐字节等价于改写前（临时脚本 17/17 验过），自动发现的新成员一律追加在末尾。
import { familyFiles, familySrc } from './_source-families.mjs';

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


// —— 采集仓「临时工作台」（篇18§6 / 用户 2026-07-15：抓抖音·快手评论 → 每批存成 .md 到临时夹、收尾即清、防占磁盘）——
export const listHarvestBatches = (folder: string): string[] =>
  fs.readdirSync(folder).filter((n) => /^批次-\d+\.md$/.test(n)).sort();

// —— 体验·技能 / 知识库「一键批量导出 / 导入」（用户 2026-06-25）——
//    需求：技能和知识库各加「一键批量导出（导出固定格式文件包）」+「一键批量导入（导入后批量安装这些技能/知识）」。
//    本组门禁**真取生产路由处理函数**（createSkillsRouter / createKnowledgeRouter）跑整条「路由→store→（知识库）建向量」，
//    钉死四件事：① 导出是固定格式包、剥离 id/时间等实例字段；② 导入＝在目标工作区批量新建（重新生成 id）、字段不丢、工作区隔离；
//    ③ 去重看「名称/标题＋内容」：同名但内容不同＝两个不同的、都装（修复用户 2026-06-25 真 bug：7 个技能里有两个同名「世昌招聘助理」内容不同、旧的按名去重把一个当重复挡掉、少装一个）；
//       只有连内容都一字不差才算真重复、跳过（同一个包重复导入不翻倍）；绝不覆盖既有；无数量上限（有多少装多少·一个不少）、格式不符（kind 错）400 拒绝且不动数据；
//    ④ 知识库导入对「已开启向量」的库**逐条建索引**（断了＝导入的知识在语义检索里搜不到、用户最在意的「改一处先摸全链」）。
//    与上面建索引进度测试同款手法：从路由栈取「最后一个 handler」跳过鉴权中间件，只验业务接线。
export function lastHandlerFor(router: unknown, method: string, routePath: string): (req: unknown, res: unknown, next: () => void) => void {
  const stack = (router as {
    stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
  }).stack;
  const layer = stack.find((l) => l.route?.path === routePath && l.route.methods?.[method]);
  assert.ok(layer?.route, `应能在路由里找到 ${method.toUpperCase()} ${routePath} 这一层——找不到说明路由结构变了、本闸需同步`);
  const hs = layer!.route!.stack;
  return hs[hs.length - 1]!.handle;
}
// 跑某路由的**完整**中间件链（requireAuth→adminOnly→真 handler，按 next() 顺序），用于验证守卫真的拦得住——
//   lastHandlerFor 只拿最后一个 handler、会绕过守卫，故权限类断言必须走整链。任一守卫 res.status().json() 不调 next() 即中断。
export function runRouteChain(router: unknown, method: string, routePath: string, req: unknown, res: unknown): void {
  const stack = (router as {
    stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
  }).stack;
  const layer = stack.find((l) => l.route?.path === routePath && l.route.methods?.[method]);
  assert.ok(layer?.route, `应能在路由里找到 ${method.toUpperCase()} ${routePath} 这一层`);
  const hs = layer!.route!.stack.map((s) => s.handle);
  let i = 0;
  const next = (): void => {
    const h = hs[i++];
    if (h) h(req, res, next);
  };
  next();
}
// 极简 mock res：支持 res.json(o) 与 res.status(c).json(o)，记录 statusCode 与 body；locals.auth 供 getAuth 读出工作区。
export function mockRes(auth: unknown) {
  const res = {
    locals: { auth },
    statusCode: 200,
    body: undefined as unknown,
    status(c: number) {
      res.statusCode = c;
      return res;
    },
    json(o: unknown) {
      res.body = o;
      return res;
    },
  };
  return res;
}
// 跑一个**可能是 async 的** handler 并等它真正跑完（async handler 内部 `await store.xxx()` 后才调 res.json，
// 所以必须 await 这一次调用、否则同步读 res.body 会读到 undefined）。对同步 handler（返回 undefined）：await undefined 即刻完成，零影响。
// 用户 2026-06-29「技能匹配方式」把 /recall、/exam-cases/run 改成 async（computeOverride 是异步），相应测试改用本 helper 等结果。
export async function callHandler(
  h: (req: unknown, res: unknown, next: () => void) => void,
  req: unknown,
  res: unknown,
): Promise<void> {
  await (h(req, res, () => {}) as unknown as Promise<void> | undefined);
}
// 跑某路由的**整条处理链**（含所有中间件：requireAuth/perm/adminOnly + 最终 handler），用 Express 同款 next 串接：
// 某个中间件不调用 next（已 res.status().json() 响应）则链自然中止——这样才能真正验证 adminOnly/requireAuth 这类**前置守卫**。
// （lastHandlerFor 只取最后一个 handler，会跳过前置守卫；验「仅管理员 403」必须走整条链。）
export function runRoute(router: unknown, method: string, routePath: string, req: unknown, res: unknown): void {
  const stack = (router as {
    stack: Array<{ route?: { path?: string; methods?: Record<string, boolean>; stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> } }>;
  }).stack;
  const layer = stack.find((l) => l.route?.path === routePath && l.route.methods?.[method]);
  assert.ok(layer?.route, `应能在路由里找到 ${method.toUpperCase()} ${routePath} 这一层——找不到说明路由结构变了、本闸需同步`);
  const handlers = layer!.route!.stack.map((h) => h.handle);
  let i = 0;
  const next = (): void => {
    const h = handlers[i++];
    if (h) h(req, res, next);
  };
  next();
}

// —— 编程模型配置（用户 2026-06-20：编程要用编程大模型，"编程"与"对话"的配置方式不同）——
//    把各家官方"写代码"的配置规矩钉死：温度各家互相矛盾（DeepSeek 0.0 / Kimi 0.6 / MiniMax 必须>0 /
//    推理模型与推理通道根本不接受温度），一套对话参数发给所有家至少三家会出毛病。这条门禁守住
//    coding-profile.ts 的分流不被改坏——尤其"推理模型绝不下发温度""MiniMax 温度>0"两条最易踩。
export const C = (type: ProviderTypeForTest, baseURL: string, model: string) => codingProfile({ type, baseURL, model });
export type ProviderTypeForTest = Parameters<typeof codingProfile>[0]['type'];

// —— 云端文档归档（用户 2026-06-24）：云部署版生成的各类文档**绝不堆服务器桌面**（无人值守、长期没人清，
//    时间久了桌面被各种文件沾满）。改按「用户 → 角色」两层落到专属文件夹 <应用数据根>/deliveries/<用户>/<角色>，
//    各归各、互不相扰；且云端是**后台静默归档**——不把服务器路径回给网页用户（他们用不上、徒增"我电脑没这路径"
//    的困惑，文档照常出下载卡片下到自己电脑）。本机版（同事自己电脑）仍存桌面、一字不变。下面把这套行为钉死。
/** cli.py 及其等价拆出模块的合并源码（2026-08-22 热点拆分：studio 命令族已平移到 cli_studio.py——
 *  钉「处理器本体内容」的门禁必须两处合并看；只钉 cli.py 自身结构（如分发表）的门禁仍单读 cli.py）。 */
export function readCliSrc(): string {
  return familySrc('cli');
}
/** chat/jobs.ts + 等价拆出的 media-prep.ts（2026-08-24 作业内媒体预处理族）+ worker-pool.ts
 *  （2026-09-05 T114 常驻对话工作进程池族）合并源码——钉这些本体的门禁必须合并看，否则拆一次漏一截。 */
export function readChatJobsSrc(): string {
  return familySrc('chatJobs');
}

/** chat/routes.ts + 等价拆出的 voice-routes/ppt-routes 合并源码（2026-08-22 方案 7.7 拆分：语音族端点已平移——
 *  钉「语音/PPT 端点本体」的门禁必须合并看；只钉 routes.ts 自身结构的门禁仍单读）。 */
export function readChatFamilySrc(): string {
  return familySrc('chatFamily');
}

/** core/engine-run.ts 及其等价拆出模块的合并源码（2026-08-23：语音/翻译运行族 engine-voice.ts 已拆出——钉这些本体的门禁必须合并看）。 */
export function readEngineRunSrc(): string {
  return familySrc('engineRun');
}

/** engine cli.py 及其等价拆出模块的合并源码（2026-08-23：cli_studio/cli_ppt/cli_kb/cli_voice/cli_image/cli_doc 已拆出——
 *  钉子命令本体的门禁必须合并看；只钉 cli.py 自身结构的门禁仍单读）。 */
export function readEngineCliSrc(): string {
  return familySrc('engineCli');
}

/** engine tools.py 及其等价拆出模块的合并源码（2026-08-22：mediatools/rpatools/moa 已拆出——
 *  钉「工具本体」的门禁必须合并看；只钉 tools.py 自身结构的门禁仍单读）。 */
/** 合并读名单的**唯一真源**（2026-09-05 收口）：此前 regression-chat 的「拆分架构收门」自己抄了第二份，
 *  两份必然漂——新增族模块只补一处就当场红。两边一律引这一个常量。
 *  P9（2026-09-07）：不再手抄，改由 source-families 按 tools.py 的再导出闭包算出来
 *  （二级再导出的 mediaassets.py 靠传递闭包留住；imageroles.py / wordcount.py 是这一算补回来的漏读）。 */
export const ENGINE_TOOLS_MERGED = familyFiles('engineTools').map((f) => f.slice(f.lastIndexOf('/') + 1));

export function readEngineToolsSrc(): string {
  return familySrc('engineTools');
}

/** ChatHome.vue 及其等价拆出的 utils 子模块合并源码（方案 7.8 状态下沉：2026-08-22 第一片 conversation.ts
 *  消息/会话类型面 + serializeConv + 方案卡归一迁移；2026-08-23 第三片 attachments.ts 附件管线、第四片 panelStack.ts Esc 弹层关闭链、
 *  第五片 imageview.ts 图片查看器；2026-08-24 第七片 speakrun.ts 语音朗读控制器、第八片 micinput.ts 麦克风语音输入控制器；2026-08-25 draftManage.ts 草稿组合式、conversationCrud.ts 会话 CRUD 组合式正式接线
 *  ——钉这些本体的门禁必须合并看）。
 *  T52 拆分（2026-09-03）：模板/脚本再拆 components/chat/ 五子组件 + ctx.ts，组合式下沉 utils/chatConvs·chatSend·chatSched·chatDeliveries——
 *  盯模板标记（@click/class 名/文案）或拆出脚本的门禁同样必须合并看。 */
export function readChatHomeSrc(): string {
  return familySrc('chatHome');
}

/** SkillsPanel.vue 及其等价拆出的 utils 子模块合并源码（2026-08-23 纯表单逻辑拆 skillform；2026-08-24 版本备份区拆 skillbackups、自检族拆 skillselfcheck——钉这些本体的门禁必须合并看）。 */
/** agent.py + 拆出的 agentdraft（草稿兜底）/agentretry（连接重试）/agentcoding（编程参数）/agentthink（思考剥离）/agentcompress（上下文压缩）/agentturn（回合边界与错误人话）/agenttrunc（输出截断感知）/agentround（回合到顶自动续轮）合并源码。 */
export function readAgentSrc(): string {
  return familySrc('agent');
}

/**
 * RpaPanel.vue + 拆出的 utils 子模块合并源码（2026-09-10 C21 纯逻辑下沉六块）。
 * 钉 RPA 面板本体的门禁必须合并看——字面量随模块搬走之后，单读 .vue 会把「还在」误判成「没了」。
 */
export function readRpaPanelSrc(): string {
  return familySrc('rpaPanel');
}

/** rpa/routes.ts + 拆出的 routes-templates.ts（模板族）合并源码。 */
export function readRpaRoutesSrc(): string {
  return familySrc('rpaRoutes');
}

/** studio.py + 拆出的 studiosub.py（字幕族）合并源码（2026-08-27 第一族拆出）。 */
export function readStudioCoreSrc(): string {
  return familySrc('studioCore');
}

/** ModelManager.vue + 拆出的 mediacfg.ts（媒体参数配置族）/ vecstatus.ts（向量分页嵌入源状态族·T117）合并源码。 */
export function readModelManagerSrc(): string {
  return familySrc('modelManager');
}

export function readSkillsPanelSrc(): string {
  return familySrc('skillsPanel');
}

/** 知识库面板 + 拆出的条目列表/编辑器/批量整理（2026-12-13 拆分）合并源码——钉这些本体的门禁必须合并看。 */
export function readKnowledgePanelSrc(): string {
  const dir = new URL('../../frontend/src/components/', import.meta.url);
  return ['KnowledgePanel.vue', 'KnowledgeEntries.vue', 'KnowledgeEditor.vue', 'KnowledgeBatch.vue']
    .map((f) => fs.readFileSync(new URL(f, dir), 'utf8'))
    .join('\n');
}

// —— 样式断言两件套 ——
//    换配色时，写死「某处必须是某个色值」的断言一改就红，也说明不了看不看得清。改成两步：
//    先取出这条规则真正写了什么（cssDecls），再按 theme.css 的取值把对比度算出来（themeContrast）。
//    算法与 apps/frontend/test/theme-contrast.test.ts 相同。
const flatCss = (text: string): string => text.trim().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ',');

/** 按最外层的分隔符切开，括号里的不切（:is(.a,.b) 和 color-mix(…) 都带逗号）。 */
function splitOuter(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (text[i] === sep && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
  }
  return [...out, text.slice(from)];
}

/**
 * 某个选择器写了哪些属性，后写的盖前写的。src 可以是 .css，也可以是（合并的）.vue 源码，后者只看 <style>。
 * selector 给字符串时要整条对上，给正则时按归一后的选择器匹配（逗号后不留空格）。
 * 默认不看 @media 里的规则，传 media（如 '(max-width: 700px)'）就只看那一段。
 */
export function cssDecls(src: string, selector: string | RegExp, media = ''): Record<string, string> {
  const styles = src.includes('<style') ? [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n') : src;
  const css = styles.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const want = typeof selector === 'string' ? flatCss(selector) : selector;
  const decls: Record<string, string> = {};
  const walk = (text: string, inMedia: boolean): void => {
    for (let i = 0; i < text.length;) {
      const open = text.indexOf('{', i);
      if (open < 0) return;
      let depth = 1, end = open + 1;
      for (; end < text.length && depth > 0; end++) depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0;
      const head = flatCss(text.slice(i, open).replace(/^[\s\S]*;/, '')), body = text.slice(open + 1, end - 1);
      if (head.startsWith('@media')) {
        if (media && flatCss(head.slice(6)) === flatCss(media)) walk(body, true);
      } else if (!head.startsWith('@') && inMedia === !!media
        && splitOuter(head, ',').some((one) => (typeof want === 'string' ? one === want : want.test(one)))) {
        for (const line of splitOuter(body, ';')) {
          const at = line.indexOf(':');
          if (at > 0) decls[line.slice(0, at).trim()] = flatCss(line.slice(at + 1));
        }
      }
      i = end;
    }
  };
  walk(css, false);
  return decls;
}

export type ThemeVars = Record<string, string>;
/** theme.css 里深浅两套变量。浅色只写了和深色不同的那些，所以叠在深色上面。 */
export function readThemes(): { dark: ThemeVars; light: ThemeVars } {
  const css = fs.readFileSync(new URL('../../frontend/src/styles/theme.css', import.meta.url), 'utf8');
  const vars = (selector: string): ThemeVars => Object.fromEntries(Object.entries(cssDecls(css, selector))
    .filter(([key]) => key.startsWith('--')).map(([key, value]) => [key.slice(2), value]));
  const dark = vars(':root'), light = vars(":root[data-theme='light']");
  if (!dark.fg || !light.fg) throw new Error('theme.css 里没取到深浅两套变量，选择器写法变了');
  return { dark, light: { ...dark, ...light } };
}

/** 把 var()、十六进制、transparent、color-mix 算成 [红, 绿, 蓝, 不透明度 0～1]。认不得的写法直接报错，不猜。 */
export function themeColor(theme: ThemeVars, value: string): number[] {
  const v = flatCss(value);
  const name = /^var\(--([\w-]+)\)$/.exec(v)?.[1];
  if (name !== undefined) {
    if (!Object.hasOwn(theme, name)) throw new Error('theme.css 里没有变量 --' + name);
    return themeColor(theme, theme[name]);
  }
  if (v === 'transparent' || v === 'none') return [0, 0, 0, 0];
  const hex = /^#([\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.exec(v)?.[1];
  if (hex) {
    const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
    const [r, g, b, a = 255] = full.match(/../g)!.map((x) => parseInt(x, 16));
    return [r, g, b, a / 255];
  }
  const mix = /^color-mix\(in srgb,(.+?) ([\d.]+)%,(.+)\)$/.exec(v);
  if (!mix) throw new Error('认不得的颜色写法：' + v);
  const top = themeColor(theme, mix[1]), rest = themeColor(theme, mix[3]), share = Number(mix[2]) / 100;
  const alpha = top[3] * share + rest[3] * (1 - share);
  return alpha === 0 ? [0, 0, 0, 0]
    : [...[0, 1, 2].map((i) => (top[i] * top[3] * share + rest[i] * rest[3] * (1 - share)) / alpha), alpha];
}

/** 字压在底上的对比度。under 从外到里写出底色后面还垫着什么，半透明的一层层叠出来再算。 */
export function themeContrast(theme: ThemeVars, ink: string, surface: string, ...under: string[]): number {
  const over = (top: number[], back: number[]): number[] => back.map((v, i) => top[i] * top[3] + v * (1 - top[3]));
  const luminance = (c: number[]): number => c.reduce((sum, value, i) => {
    const v = value / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
  const back = ['var(--page-bg)', ...under, surface].reduce((b, layer) => over(themeColor(theme, layer), b), [0, 0, 0]);
  const [hi, lo] = [luminance(over(themeColor(theme, ink), back)), luminance(back)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

/** StudioEditor.vue + 等价拆出的 dragmath.ts/studiometa.ts 合并源码（2026-08-24：拖拽归一换算数学、素材探真身族已平移——钉这些本体的门禁必须合并看）。 */
export function readStudioEditorSrc(): string {
  return familySrc('studioEditor');
}

/** screencut.py + 等价拆出的 screencut_spans.py（区间数学族）+ screencutfilters.py（滤镜图谱建造族）+ screenops.py（快操作族·2026-08-27）合并源码。 */
export function readScreencutSrc(): string {
  return familySrc('screencut');
}

/** channels/wechat-gateway.ts 及其等价拆出模块的合并源码（2026-08-30：引擎对话驱动族 build*Gen/EngineChatResult/
 *  spawnEngineChat/runEngineChat 拆到 engine-chat.ts 断循环互引——钉这些本体的门禁必须合并看）。 */
export function readWechatGatewaySrc(): string {
  // T54（2026-09-03）：个人微信的上下文装配/引擎调用/事件回写并入公共核心 gateway-reply——微信路门禁必须三件合并看。
  return familySrc('wechatGateway');
}

/** studio/routes.ts 及其等价拆出模块的合并源码（2026-08-23：请求负载解析族 parse.ts 已拆出——钉这些本体的门禁必须合并看）。 */
export function readStudioRoutesSrc(): string {
  return familySrc('studioRoutes');
}

export function readSkillsStoreSrc(): string {
  return familySrc('skillsStore');
}

export function withTestEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const keys = Object.keys(overrides);
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k]!;
  }
  try {
    fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k]!;
    }
  }
}

// —— 生成任务"程序重启不丢"（用户 2026-06-25 亲遇：刷新页面任务被打断、显示"作业不存在或已过期"。根因是
//    后端重启把纯内存里的在飞作业全清了）：现在每个作业的事件流落盘 <数据根>/chat-jobs/<id>.ndjson，后端启动
//    时从盘上恢复——完成过的原样取回，被重启打断的（无 end）补一句诚实收尾 + end，绝不再让前端看到吓人的报错。
//    下面把这套"重启恢复"的关键行为钉死：归属隔离、对话过滤、被打断补收尾、已完成不乱补、别人的作业取不到。
export function writeJobFile(dir: string, id: string, meta: Record<string, unknown>, events: unknown[]): void {
  const header = JSON.stringify({ __meta__: { id, ...meta } });
  const body = events.map((e) => JSON.stringify(e)).join('\n');
  fs.writeFileSync(path.join(dir, `${id}.ndjson`), header + '\n' + body + (body ? '\n' : ''));
}

// —— 公平并发闸 FairGate（云端多人共用·用户 2026-06-27「按人排队、避免一个人占满」）——
//    每条对话 spawn 引擎前先申请名额；占满了按用户公平排队（绝不丢任务、绝不限制任何人的工作量/时长）。
//    这几条钉死它的核心承诺：名额够当场放行、占满公平排队、后到者不被一个人的积压饿死、可取消、归还幂等、名额自动定档。
export const gateFlush = (): Promise<void> => new Promise((r) => setImmediate(r));

// ============================================================================
// 模块 A · 出厂播种器 幂等门禁（开发设计文档 §13.2）
//   覆盖：首次播种成功 / 重启不重复 / 用户改过·删过不被覆盖·复活 / 首席身份整体让路 /
//        activeId 开箱复位到默认首席 + 老用户选择被保留 / 版本升级增量补发。
//   用合成种子 fixture（OWLAGENT_SEED_DIR + 临时数据根）确定性验证逻辑，不依赖真实 186 条资产、不碰运行中的产品。
// ============================================================================
export interface FxRole {
  seedId: string;
  id: string;
  name: string;
  prompt: string;
  isDefault?: boolean;
  memory?: { seedId: string; kind: 'fact' | 'preference'; text: string; important?: boolean }[];
  knowledge?: { seedId: string; title: string; content: string; source?: string }[];
  skills?: { seedId: string; name: string; prompt: string; category?: string; triggers?: string; examples?: string }[];
}
export function buildSeedFixture(dir: string, seedVersion: number, roles: FxRole[]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'seed-manifest.json'), JSON.stringify({ seedVersion }));
  fs.writeFileSync(
    path.join(dir, 'personas.json'),
    JSON.stringify({
      roles: roles.map((r) => ({ seedId: r.seedId, id: r.id, name: r.name, prompt: r.prompt, isDefault: !!r.isDefault })),
    }),
  );
  for (const r of roles) {
    const rd = path.join(dir, 'roles', r.id);
    fs.mkdirSync(rd, { recursive: true });
    fs.writeFileSync(path.join(rd, 'memory.json'), JSON.stringify({ items: r.memory || [] }));
    fs.writeFileSync(path.join(rd, 'knowledge.json'), JSON.stringify({ items: r.knowledge || [] }));
    fs.writeFileSync(path.join(rd, 'skills.json'), JSON.stringify({ items: r.skills || [] }));
  }
}
export function mkSeedStores(appRoot: string): SeedStores {
  return {
    personas: new PersonaStore(appRoot),
    memory: new MemoryStore(appRoot),
    knowledge: new KnowledgeStore(appRoot),
    skills: new SkillsStore(appRoot),
  };
}
export function expertWs(personas: PersonaStore, username: string, name: string): string {
  return personas.list(username).personas.find((x) => x.name === name)?.workspaceKey || '';
}
export const FX_V1: FxRole[] = [
  {
    seedId: 'persona:chief',
    id: 'chief',
    name: '测试首席',
    prompt: '首席人设·总指挥',
    isDefault: true,
    memory: [
      { seedId: 'mem:chief:0', kind: 'fact', text: '首席人格记忆甲' },
      { seedId: 'mem:chief:1', kind: 'fact', text: '首席人格记忆乙' },
    ],
  },
  {
    seedId: 'persona:e1',
    id: 'e1',
    name: '测试专家一',
    prompt: '专家一人设',
    memory: [{ seedId: 'mem:e1:0', kind: 'fact', text: '专家一记忆甲' }],
    knowledge: [{ seedId: 'kb:e1:0', title: '专家一知识甲', content: '知识内容甲' }],
    skills: [{ seedId: 'skill:e1:0', name: '专家一技能甲', prompt: '技能提示甲' }],
  },
];
/** 在指定种子目录 + 临时数据根下跑播种逻辑，自动设/还原 OWLAGENT_SEED_DIR。 */
export function withSeedDir<T>(seedDir: string, fn: () => T): T {
  const prev = process.env.OWLAGENT_SEED_DIR;
  process.env.OWLAGENT_SEED_DIR = seedDir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_SEED_DIR;
    else process.env.OWLAGENT_SEED_DIR = prev;
  }
}

// —— 存量用户「去品牌化」补丁 fixtures：老出厂人设统一带「你是 OwlAgent 的「X」」品牌前缀（首席还带「AI」名），
//    去品牌化后同 seedVersion、仅人设变通用（首席改名去「AI」、7 专家名不变仅去前缀）。debrandLegacyPersonasForAccount
//    在重播时按品牌指纹 "OwlAgent 的「" 就地刷新，绝不碰用户改过的（无指纹）人设。
export const FX_BRANDED: FxRole[] = [
  { seedId: 'persona:chief', id: 'chief', name: 'AI 测试首席', prompt: '你是 OwlAgent 的「AI 测试首席」。\n总指挥', isDefault: true },
  { seedId: 'persona:e1', id: 'e1', name: '测试专家一', prompt: '你是 OwlAgent 的「测试专家一」。\n专家一人设' },
];
export const FX_GENERIC: FxRole[] = [
  { seedId: 'persona:chief', id: 'chief', name: '测试首席', prompt: '你是「测试首席」。\n总指挥', isDefault: true },
  { seedId: 'persona:e1', id: 'e1', name: '测试专家一', prompt: '你是「测试专家一」。\n专家一人设' },
];

// —— 存量用户「去品牌化·记忆/知识」一次性清理 fixtures（用户 2026-07-01「一次性清理」）——
//    f3fe1ac 已把这些出厂宣传物从种子里删/软化；老账号库里可能还留着（首席那 4 条 important 口号每轮必注入
//    → 空手做海报被模型照搬成品牌语，正是「海报泄漏」根因）。清理只认「与出厂原文一字不差」的指纹：记忆精确相等删、
//    知识 source 出厂种子·+ 标题双锁删；用户自己写的（主题相近、甚至同标题但非出厂 source）绝不碰。下列常量须与 seeder.ts 逐字一致。
export const BRAND_MEM_TEXTS = [
  '【长期记住】品类定位：一位专做品牌管理的内行 AI，企业的「AI 首席品牌官」，不做什么都沾一点的通用助手。',
  '【长期记住】身份定位：国货之光——中国人自己研发、最懂中国市场打法的 AI 品牌专家，每行代码自研，品牌资产留在用户自己手里。',
  '【长期记住】三句口号：把品牌交给内行 / 你的 AI 首席品牌官 / 别人给建议，它交成品。',
  '【长期记住】五大关键词：智、专、亲、科、信（智慧、专业、亲和、科技、可信）。',
];
export const BRAND_SOFTEN_OLD = '【怎么想】别人给建议，它交成品——卖的是专家级的判断和能用的成品，不是功能（《品牌核心定义·价值定位》）。';
export const BRAND_SOFTEN_NEW = '【怎么想】永远交付能直接用的成品和专家级判断，不做空泛建议、不停留在功能罗列。';
export const BRAND_KB_TITLES = ['品牌核心定义（总指挥必须守住的根）', 'AI 业务系统的固定表达'];
/** 把整套出厂宣传物注进某工作区（模拟 f3fe1ac 之前建的老账号残留）。 */
export function injectBrandLegacy(stores: SeedStores, ws: string): void {
  for (const t of BRAND_MEM_TEXTS) stores.memory.add(ws, 'fact', t, true);
  stores.memory.add(ws, 'fact', BRAND_SOFTEN_OLD, true);
  for (const title of BRAND_KB_TITLES) stores.knowledge.create(ws, { title, content: `${title}·出厂正文`, source: '出厂种子·测试' });
}

// FX_AGG：首席 + 带知识+技能的专家；供 ⑦⑧ 验证「出厂内置管理员」补装/让路两条路（首席只调自己·绝不挂任何聚合指针）。
export const FX_AGG: FxRole[] = [
  {
    seedId: 'persona:chief',
    id: 'chief',
    name: '测试首席',
    prompt: '首席人设·总指挥·统筹七位专家',
    isDefault: true,
    memory: [
      { seedId: 'mem:chief:0', kind: 'fact', text: '首席人格记忆甲', important: true },
      { seedId: 'mem:chief:1', kind: 'fact', text: '首席人格记忆乙', important: true },
    ],
  },
  {
    seedId: 'persona:e1',
    id: 'e1',
    name: '测试专家一',
    prompt: '专家一人设',
    memory: [{ seedId: 'mem:e1:0', kind: 'fact', text: '专家一记忆甲' }],
    knowledge: [{ seedId: 'kb:e1:0', title: '专家一知识甲', content: '知识内容甲' }],
    skills: [{ seedId: 'skill:e1:0', name: '专家一技能甲', prompt: '技能提示甲' }],
  },
];

// FX_CHIEF_KB：首席自带「专属」知识库（品牌核心定义之类的治理底座）。复刻真机 v2→v3：首席 knowledge.json 由空→4 条，
//   验证①首席专属知识落进「首席工作区＝用户名」（不是 r:chief，故首席知识库面板由空变非空）②版本升级只补新增、绝不重复③专家库不受影响。
export const FX_CHIEF_KB_V1: FxRole[] = [
  {
    seedId: 'persona:chief',
    id: 'chief',
    name: '测试首席',
    prompt: '首席人设·总指挥',
    isDefault: true,
    memory: [{ seedId: 'mem:chief:0', kind: 'fact', text: '首席人格记忆甲', important: true }],
    knowledge: [
      { seedId: 'kb:chief:0', title: '品牌核心定义', content: '品类/身份/价值定位 + 三句口号 + 五大关键词' },
      { seedId: 'kb:chief:1', title: '猫头鹰人格手册', content: '四条边界 + 用词红线' },
    ],
  },
  {
    seedId: 'persona:e1',
    id: 'e1',
    name: '测试专家一',
    prompt: '专家一人设',
    knowledge: [{ seedId: 'kb:e1:0', title: '专家一知识甲', content: '知识内容甲' }],
    skills: [{ seedId: 'skill:e1:0', name: '专家一技能甲', prompt: '技能提示甲' }],
  },
];

// ============================================================================
// 模块 A 续 · 播种⑩⑪⑫⑬⑭ · #6e 建用户「按勾选配备内置角色」（每账号一张白名单）——用户 2026-06-30：
//   「所有用户（管理员＋普通）默认出厂自带含 AI 首席品牌官在内的 8 个专家角色；新建用户表单默认全勾这 8 个，
//     创建时可改勾选、也可勾其他内置角色」。机制＝每账号一张 allowedRoleIds 白名单（落 seed-state 账本）：
//     建用户那一刻管理员的勾选被固化，此后只播白名单内的角色；首次登录复播也只认这份白名单，绝不偷偷补回没勾的。
//     缺省（出厂管理员／老账户／非表单创建）＝不设限＝全部（严格向后兼容）；空数组＝一个不播（管理员显式全取消）。
//   全部直接调真实生产函数（真实 seeder.seedForAccount / 导出的 listFactoryRoles / createUsersRouter 真路由处理函数），非源码字面量断言。
//   覆盖：⑩ 勾选子集只播子集（含首席门控）·未勾角色绝不出现 ⑪ 复播沿用已固化白名单（没勾的永不复活）
//        ⑫ 不勾首席→默认助手留通用空身份（首席不补装）·复播仍不补、勾的专家照常 ⑬ listFactoryRoles 读种子返回全部·默认全勾
//        ⑭ users 路由真行为：POST 把勾选的 roleIds 原样透传播种器、GET 把 builtinRoles 交给前端（UI 才渲染得出勾选项）。
// ============================================================================
export const FX_6E: FxRole[] = [
  {
    seedId: 'persona:chief',
    id: 'chief',
    name: '测试首席',
    prompt: '首席人设·总指挥',
    isDefault: true,
    memory: [
      { seedId: 'mem:chief:0', kind: 'fact', text: '首席人格记忆甲', important: true },
      { seedId: 'mem:chief:1', kind: 'fact', text: '首席人格记忆乙' },
    ],
    knowledge: [{ seedId: 'kb:chief:0', title: '品牌核心定义', content: '品类/身份/价值定位' }],
  },
  {
    seedId: 'persona:e1',
    id: 'e1',
    name: '测试专家一',
    prompt: '专家一人设',
    memory: [{ seedId: 'mem:e1:0', kind: 'fact', text: '专家一记忆甲' }],
    knowledge: [{ seedId: 'kb:e1:0', title: '专家一知识甲', content: '知识内容甲' }],
    skills: [{ seedId: 'skill:e1:0', name: '专家一技能甲', prompt: '技能提示甲' }],
  },
  {
    seedId: 'persona:e2',
    id: 'e2',
    name: '测试专家二',
    prompt: '专家二人设',
    memory: [{ seedId: 'mem:e2:0', kind: 'fact', text: '专家二记忆甲' }],
    knowledge: [{ seedId: 'kb:e2:0', title: '专家二知识甲', content: '知识内容乙' }],
    skills: [{ seedId: 'skill:e2:0', name: '专家二技能甲', prompt: '技能提示乙' }],
  },
];

// ============================================================================
// 模块 A2 · 恢复出厂配置（#6d）——用户 2026-06-30：
//   「其他七个专家的知识库、记忆、技能也恢复到默认出厂配置」。
//   restoreFactoryForAccount：把该账号「已安装且白名单允许」的角色的知识库/记忆/技能刷回出厂种子，
//   语义＝refresh-seeded + preserve-user + backup-first：先整包备份→删出厂条目(知识按 source、技能按指令/名称、记忆按归一文本)→按种子重建；
//   用户自建条目原样保留；绝不动人设；尊重 allowedRoleIds 白名单 + 仅已安装 + 可选 roleIds 子集；从没播过种/账号不存在 → 优雅空转。
//   全部直接调真实生产函数（真实 seeder.restoreFactoryForAccount / createUsersRouter 真路由处理函数），非源码字面量断言。
//   覆盖：㉑ 核心三件套出厂刷新+用户自建保留+先备份(首席与专家都恢复) ㉒ roleIds 子集只恢复指定角色、其余不碰
//        ㉓ 白名单只恢复允许且已安装的角色(单子集外即便点名也不恢复) ㉔ 从没播种/空用户名 → 空转不报错不造数据
//        ㉕ 绝不动人设(改名的专家照样恢复三件套但人设名不变·改了身份的默认首席被跳过不恢复)
//        ㉖ users 路由真行为：POST /:username/restore-factory 把 roleIds 透传、回执 summary；用户不存在→404、种子未就绪→503。
// ============================================================================
export const FX_6D: FxRole[] = [
  {
    seedId: 'persona:chief',
    id: 'chief',
    name: '测试首席',
    prompt: '首席人设·总指挥',
    isDefault: true,
    memory: [
      { seedId: 'mem:chief:0', kind: 'fact', text: '首席记忆甲', important: true },
      { seedId: 'mem:chief:1', kind: 'fact', text: '首席记忆乙' },
    ],
    knowledge: [{ seedId: 'kb:chief:0', title: '首席知识甲', content: '首席内容甲', source: '出厂种子·测试首席' }],
  },
  {
    seedId: 'persona:e1',
    id: 'e1',
    name: '测试专家一',
    prompt: '专家一人设',
    memory: [
      { seedId: 'mem:e1:0', kind: 'fact', text: '专家一记忆甲' },
      { seedId: 'mem:e1:1', kind: 'preference', text: '专家一偏好甲' },
    ],
    knowledge: [
      { seedId: 'kb:e1:0', title: '专家一知识甲', content: '专家一内容甲', source: '出厂种子·测试专家一' },
      { seedId: 'kb:e1:1', title: '专家一知识乙', content: '专家一内容乙', source: '出厂种子·测试专家一' },
    ],
    skills: [{ seedId: 'skill:e1:0', name: '专家一技能甲', prompt: '专家一技能提示甲' }],
  },
  {
    seedId: 'persona:e2',
    id: 'e2',
    name: '测试专家二',
    prompt: '专家二人设',
    memory: [{ seedId: 'mem:e2:0', kind: 'fact', text: '专家二记忆甲' }],
    knowledge: [{ seedId: 'kb:e2:0', title: '专家二知识甲', content: '专家二内容甲', source: '出厂种子·测试专家二' }],
    skills: [{ seedId: 'skill:e2:0', name: '专家二技能甲', prompt: '专家二技能提示甲' }],
  },
];

// ════════════════════════════════════════════════════════════════════════════
// 模块E §7.1/§7.2/§7.5·品牌风格（LOGO + 设计风格 + 来源水印）：存储/归一/导入导出/PNG 提醒/路由 全链门禁。
// ════════════════════════════════════════════════════════════════════════════

/** 造一个最小合法 PNG 头：colorType 6/4＝带 Alpha（透明）；2/0＝无 Alpha。够 isTransparentPng 判 IHDR。 */
export function brandTestPng(colorType: number): Buffer {
  const buf = Buffer.alloc(40);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) buf[i] = sig[i];
  buf.writeUInt32BE(13, 8); // IHDR 数据长度
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(1, 16); // 宽
  buf.writeUInt32BE(1, 20); // 高
  buf[24] = 8; // 位深
  buf[25] = colorType; // 颜色类型
  return buf;
}
/** 造一个「真彩(colorType 2，IHDR 不带 Alpha) + tRNS 透明块」的 PNG：验透明判定会扫块、不只看 IHDR。 */
export function brandTestPngWithTrns(): Buffer {
  const buf = Buffer.alloc(60);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) buf[i] = sig[i];
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(1, 16);
  buf.writeUInt32BE(1, 20);
  buf[24] = 8;
  buf[25] = 2; // RGB（IHDR 无 Alpha）
  buf.writeUInt32BE(6, 33); // 下一块（tRNS）数据长度
  buf.write('tRNS', 37, 'ascii');
  return buf;
}
/** 造一个「有效 PNG 头 + 零填充到指定字节数」的大 LOGO：验字节级上限口径（>3MB 不再被丢、>16MB 温和提示）。
 *  colorType 6(RGBA) 时 isTransparentPng 只看头、不扫尾，故尾部零填充安全、判定仍为透明。 */
export function brandTestPngSized(minBytes: number, colorType = 6): Buffer {
  const head = brandTestPng(colorType);
  if (minBytes <= head.length) return head;
  const buf = Buffer.alloc(minBytes);
  head.copy(buf, 0);
  return buf;
}

// ===================== 模块F·管理员免密代登（开发文档 §8） =====================
// 切身份只发生在「唯一身份注入点」attachAuth（§8.1）；下游记忆/技能/知识库/对话等全部从 username/workspaceKey 派生，
// 故只在那一处切一次、其余自动跟随。红线（§8.3）：只能代登普通用户、不可代登管理员/自己、不可套娃、改密码/账户安全代登态拒绝、
// 强制留痕（进入/退出 + 全局写操作审计闸）。代登会话寿命同普通登录、且「边用边自动续期」（用户 2026-07-05：代登要能与被代登用户
// 长期并行、同时操作同一账号，别动不动登录过期）——只要还在用就绝不过期，仅整整一个寿命周期毫无活动才自然失效。
// 以下门禁覆盖：令牌层 / 滑动续期 / 唯一注入点 / admin 路由整条链 / 红线守卫单元 / 接线源码守卫。
//
// 中间件直呼工具：把 (req,res,next) 宽松成 unknown 三参（与 runRoute/lastHandlerFor 同款松类型），返回 next 是否被调用——便于验「守卫拦截 vs 放行」。
export function callMw(mw: unknown, req: unknown, res: unknown): boolean {
  let nexted = false;
  (mw as (q: unknown, s: unknown, n: () => void) => void)(req, res, () => { nexted = true; });
  return nexted;
}
export const authOf = (res: unknown) => getAuth(res as never);

// ============================================================================
// 工具/插件纳管（用户 2026-07-04·#437）：全部内置工具在插件页可见、按角色开关、恢复出厂、
//   三处 spawn（网页对话/外部通道/定时任务）统一按角色下发「减法名单」。把这套的**安全红线与覆盖完整性**
//   钉成断言：谁日后漏了一个工具、松了隔离、把「只减不增」改成能放开高危、或哪处 spawn 忘了下发——跑一次立刻红。
// ============================================================================

// 引擎**全部**内置工具真名的**记录基线**（2026-07-04 首次从活引擎 owlagent_engine.tools.TOOLS.keys() 现场 dump 41 个；
// 2026-07-08 增量随「火山方舟套餐工具接进对话」追加 search_pro_dataset（增量2）与 doubao_search（增量3）；
// 2026-07-10 增量随「火山方舟 3D 生成接进对话」追加 make_3d（增量4）；后续新增工具继续登记在下方。
// 注意：覆盖完整性的**真正核对是现场读引擎 tools.py**（见下方 liveEngineModelTools），不再拿这份冻结名单当准绳——
// 冻结名单会随引擎悄悄增删而烂尾（两边都在后端仓库、一起没动就假绿）。这份基线降级为「引擎工具集变没变」的人肉提示：
// 引擎一旦增删工具，下方 deepEqual 会红，提醒把新工具归进 catalog.ts + 刷新这份基线，二者做齐再交付。
export const ENGINE_TOOLS_2026_07_04 = [
  'add_to_knowledge', 'browser', 'cancel_knowledge_task', 'clarify', 'coding_plan', 'consult_models', 'propose_plans',
  'copy_file', 'create_scheduled_task', 'create_skill', 'delete_file', 'cutout_batch', 'cutout_image', 'delegate_task', 'deploy_local_model', 'doubao_search', 'video_comments', 'edit_document', 'edit_file', 'edit_image',
  'fetch_media_task', 'find_kp_contacts', 'forget', 'harvest', 'showcase_animation', 'showcase_promo', 'list_dir', 'list_elements', 'list_windows', 'load_rules',
  'make_3d', 'make_document', 'make_image', 'make_knowledge_base_doc', 'make_music', 'make_speech',
  'make_video', 'manage_todo', 'merge_documents', 'observe_screen', 'operate_computer', 'organize_chat_records',
  'organize_folder_to_knowledge', 'organize_materials', 'parse_video_link', 'probe_media', 'trim_video', 'read_chat',
  'inspect_document', 'read_file', 'read_folder', 'read_knowledge_entry', 'remember', 'rig_vehicle', 'rpa_analyze_failure', 'rpa_generate_flow', 'rpa_list_flows', 'rpa_run_flow', 'rpa_run_status', 'run_command', 'search_files', 'search_knowledge', 'search_pro_dataset', // 2026-09-21 干活中途查知识库两件（engine/kbsearch.py）
  'send_file', 'system_checkup', 'transform_document', 'translate_pdf_keep_layout', 'split_document', 'update_profile', 'web_fetch', 'web_search', 'write_file',
];

// #437「插件页展示引擎全部工具」的防线，必须对着**引擎真身**核，不能只对一份冻结在本仓库里的快照——
// 否则引擎哪天新增了一个模型可调用工具、而目录（catalog.ts）没跟上，「快照 vs 目录」两边都在后端仓库里、
// 一起没动就仍然对得上、这条门禁照绿，那个新工具就在插件页里「隐身」（用户看不到、关不掉），
// 恰恰是本需求要根除的漏洞。故此处现场读引擎 tools.py 的 TOOLS 注册表当**唯一事实源**，再和目录逐一对齐。
export function liveEngineModelTools(): string[] {
  // 统一换行为 \n（引擎源码在 Windows 上可能是 \r\n，否则「顶格 }」这类锚点会错位）。
  const src = readEngineToolsSrc();
  const tables = ['TOOLS', ...[...src.matchAll(/\nTOOLS\.update\(([A-Z][A-Z0-9_]*)\)/g)].map((m) => m[1])];
  return tables.flatMap((table) => {
    const start = src.indexOf(`\n${table} = {`);
    assert.ok(start >= 0, `没在引擎工具族里找到 ${table} 注册表——路径或写法变了，请核对（找不到宁可红也不放过）`);
    // 字典的收尾是**顶格**独占一行的「}」；内部工具/嵌套结构的收尾都带缩进。
    const end = src.indexOf('\n}\n', start + 1);
    assert.ok(end > start, `没找到 ${table} 注册表的收尾「}」——请核对引擎工具族`);
    const block = src.slice(start, end);
    // 顶层工具键＝正好 4 空格缩进的「"名字": {」（参数/属性等嵌套键缩进更深，不会误匹配）。
    return [...block.matchAll(/^    "([a-z_0-9]+)": \{/gm)].map((m) => m[1]);
  });
}
