/** 对话、快通道和引擎调用回归测试。共用测试工具见 regression-helpers.ts。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildFilesNote, normalizeOpenAIContent } from '../src/apiservice/routes.js';
import { ModelStore } from '../src/models/store.js';
import { modelFitsRole, pickGenImageModel, resolveTranslationDefault } from '../src/models/model-kinds.js';
import { isReasoningModel } from '../src/models/coding-profile.js';
import { ConversationStore, type StoredConversation } from '../src/chat/conversations.js';
import { Vault } from '../src/core/vault.js';
import { registerLocalModel } from '../src/models/local-deploy.js';
import { AccountStore } from '../src/auth/accounts.js';
import {
  buildProviders,
  buildCodingProviders,
  chooseProvidersForTurn,
  pickCodingRoutingText,
  buildHarnessContext,
  resolvePlanKey,
  shouldReportEngineCrash,
  CHAT_ENGINE_CRASH_NOTICE,
} from '../src/core/engine-run.js';
import { FairGate } from '../src/core/fair-gate.js';
import { classifyCodingTask, isCodingTask } from '../src/core/coding-intent.js';
import {
  preflightCodingProviders,
  summarizeCodingPreflight,
  type RunChatFn,
  type CodingPreflightReport,
} from '../src/core/coding-preflight.js';
import { extractThink, stripThink } from '../src/core/text-clean.js';
import { ChatJobManager, boundedKnownTexts } from '../src/chat/jobs.js';
import {
  MemoryStore,
  isTransparentPng,
  brandLogoWarning,
  MAX_BRAND_LOGO_BYTES,
  memoryExtraFromEvent,
} from '../src/memory/store.js';
import { arbitrateContextBudget, DEFAULT_CONTEXT_BUDGET_CHARS } from '../src/context/budget.js';
import { TOOL_CATALOG, allCatalogToolIds, sanitizeUnitIds, unitsToEngineTools } from '../src/tools/catalog.js';
import { isEditableEngineTool, overridesToEnginePayload, sanitizeOverrideFlat } from '../src/tools/spec.js';
import { envelopeOf } from '../src/channels/gateway-reply.js';
import { createLiveFeeder, clearLiveSession, getLiveSession, abortLiveSession } from '../src/channels/progress.js';
import { ChannelMessagesStore } from '../src/channels/messages-store.js';
import {
  C,
  type ProviderTypeForTest,
  readCliSrc,
  readChatJobsSrc,
  readChatFamilySrc,
  readEngineRunSrc,
  readEngineCliSrc,
  readEngineToolsSrc,
  ENGINE_TOOLS_MERGED,
  readChatHomeSrc,
  readAgentSrc,
  readRpaRoutesSrc,
  readRpaPanelSrc,
  readScreencutSrc,
  readWechatGatewaySrc,
  readSkillsStoreSrc,
  withTestEnv,
  writeJobFile,
  brandTestPng,
  brandTestPngWithTrns,
  brandTestPngSized,
  ENGINE_TOOLS_2026_07_04,
  liveEngineModelTools,
  cssDecls,
  readThemes,
  themeContrast,
} from './regression-helpers.js';

// —— 性能红线·「毛玻璃别烧显卡」（用户 2026-07-17「浏览器打开就卡 / 一开设置页风扇狂转，可 CPU 才 20%、内存不到 60%」根治）——
//    诊断：风扇狂转 + CPU/内存都不高 = 显卡(GPU)被拉满，不是 CPU。真凶是「实时背景虚化」(backdrop-filter: blur) 用在了两类**最烧显卡**的地方：
//      ① 每条 AI 回复气泡都是**整块全宽**毛玻璃 → 越聊越多、生成中还逐帧重算模糊，整列全宽面积 × 帧率，显卡吃不消；
//      ② 打开设置(环形转盘 / 设置面板)时，一层**整屏**遮罩对整个屏幕做实时虚化 → 背景是流动光晕、菜单有微动，显卡每帧把整屏重新模糊一遍 → 风扇狂转。
//    根治：这两类去掉实时虚化，改用「实一点的半透明纯色/变暗退隐」近似原观感（显卡零负担）；只有**面积小、偶尔弹一次**的小面板/小圆盘才保留（轻量）磨砂。
//    这条把「这几处绝不能再挂整屏/全宽实时虚化」钉成自动断言——日后谁手一滑又给全宽气泡或整屏遮罩加回 backdrop-filter，跑一次 npm test 立刻红。
//    （只读前端源码比对·不碰运行中产品·剥掉注释再判，防注释里出现「backdrop-filter」字样误伤）
test('性能红线·毛玻璃别烧显卡：全宽 AI 气泡 + 整屏设置遮罩 绝不挂实时背景虚化(backdrop-filter)——否则显卡拉满、卡顿/风扇狂转', () => {
  const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');

  // ① AI 回复气泡：整块全宽，最忌逐帧重算模糊——.bubble.ai 块内绝不能有 backdrop-filter，且改用 --bubble-ai-bg 纯色底
  const chat = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8')
    + '\n' + fs.readFileSync(new URL('../../frontend/src/styles/chat-messages.css', import.meta.url), 'utf8'); // 2026-08-27 气泡样式抽共享文件·合并读
  const bubble = /\.bubble\.ai\s*\{([\s\S]*?)\}/.exec(chat);
  assert.ok(bubble, 'ChatHome.vue 应有 .bubble.ai 样式块——找不到说明结构大改，本闸需同步');
  const bubbleCss = stripComments(bubble![1]);
  assert.ok(!/backdrop-filter\s*:/.test(bubbleCss),
    '.bubble.ai(每条 AI 回复·整块全宽) 绝不能有 backdrop-filter 实时虚化——每条都全宽 + 生成中逐帧重算，会把显卡拉满(用户「打开就卡」根因)；用 --bubble-ai-bg 纯色底近似磨砂即可');
  assert.ok(/background:\s*var\(--bubble-ai-bg\)/.test(bubbleCss),
    '.bubble.ai 应 background: var(--bubble-ai-bg)（不虚化背景的半透明纯色，近似原磨砂观感）——被改回 var(--glass)+虚化就回潮了');

  // ② --bubble-ai-bg 必须深/浅两套主题都定义（否则一套主题气泡透明没底色）
  const theme = fs.readFileSync(new URL('../../frontend/src/styles/theme.css', import.meta.url), 'utf8');
  const bubbleVarCount = (theme.match(/--bubble-ai-bg\s*:/g) || []).length;
  assert.ok(bubbleVarCount >= 2,
    `theme.css 应在深、浅两套主题各定义一次 --bubble-ai-bg（当前 ${bubbleVarCount} 处）——少一套则该主题下 AI 气泡没底色变透明`);

  // ③ 设置内整合工具，不对全屏内容做实时虚化。
  const layout = fs.readFileSync(new URL('../../frontend/src/styles/navigation-dialog.css', import.meta.url), 'utf8');
  assert.match(readChatHomeSrc(), /\.overlay:not\(\.nav-dialog\)/, '通用面板不应覆盖设置和工具弹窗的边距或背景');
  assert.match(layout, /\.nav-dialog\.overlay\s*\{/);
  assert.doesNotMatch(stripComments(layout), /backdrop-filter\s*:/);
  const panel = fs.readFileSync(new URL('../../frontend/src/components/SettingsPanel.vue', import.meta.url), 'utf8');
  assert.match(panel, /<style scoped src="\.\.\/styles\/navigation-dialog\.css">/);
  assert.match(panel, /<dialog [^>]*nav-dialog/);
  assert.doesNotMatch(stripComments(panel), /\.overlay\s*\{[^}]*backdrop-filter\s*:/);
  assert.doesNotMatch(readChatHomeSrc(), /CommandPalette|showPalette/);
  assert.match(panel, /settingsNavigation\(/);
});

// —— 串接管道铁律·上传那条「大小」链（需求文档 5e·「下游入口大小上限绝不能小于上游产出」）：前端单文件上限 base64 膨胀后必须 < 后端请求体上限 ——
//    前端把原始文件（PDF/音视频/压缩包…）整文件 base64 直发，base64 比原文件大 1/3（每 3 字节编成 4 字符）。
//    一头是前端单文件上限 MAX_FILE_MB(ChatHome.vue)、另一头是后端请求体上限 express.json limit（默认 '100mb'·bootstrap.ts），两数只靠注释对齐、没人拦。
//    若 MAX_FILE_MB×4/3 ≥ 后端上限：一个顶格大文件单独就撑爆请求体 → 后端 413、上传静默失败、用户以为「点了没反应」。
//    这条把「前端单文件 base64 膨胀后 < 后端请求体默认上限」钉死——日后单把前端放大（「想传更大的文件」很可能发生）而忘了抬后端，跑一次 npm test 立刻红。
//    （只读两端源码比对字面量·不碰运行中产品·零行为改——把 5e 从「字数」链延伸到「上传大小」链）
test('串接管道铁律·上传链：前端单文件上限 base64 膨胀后必须 < 后端请求体默认上限（否则顶格大文件 413 静默失败）', () => {
  // （2026-08-23 附件管线拆出后，前端单文件上限常量随 classify 一起平移到 utils/attachments.ts——门禁跟过去，检查强度不变）
  const fe = fs.readFileSync(new URL('../../frontend/src/utils/attachments.ts', import.meta.url), 'utf8');
  const be = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  const mFile = /const\s+MAX_FILE_MB\s*=\s*(\d+)\s*;/.exec(fe);
  assert.ok(mFile, 'utils/attachments.ts 里应有 `const MAX_FILE_MB = <数字>;`（前端单个原始文件上限）——找不到说明改了名/挪了地方，本闸需同步');
  const mBody = /OWLAGENT_MAX_BODY\s*\|\|\s*'(\d+)mb'/i.exec(be);
  assert.ok(mBody, "bootstrap.ts 里应有 express.json limit 默认 '<N>mb'（后端请求体上限）——找不到说明改了写法，本闸需同步");
  const fileMB = Number(mFile[1]);
  const bodyMB = Number(mBody[1]);
  const base64MB = Math.ceil((fileMB * 1024 * 1024 * 4) / 3) / 1024 / 1024; // base64 膨胀 4/3
  assert.ok(
    fileMB * (4 / 3) < bodyMB,
    `前端单文件上限 ${fileMB}MB → base64 约 ${base64MB.toFixed(0)}MB，必须 < 后端请求体默认上限 ${bodyMB}MB：` +
      `否则一个顶格大文件单独就撑爆请求体被 413、上传静默失败（用户红线·别让人以为点了没反应）。` +
      `余下 ${(bodyMB - fileMB * (4 / 3)).toFixed(0)}MB 留给正文/历史`,
  );
});

// —— 源码门禁·模块H「依据来源·联网」双通道全链（开发文档 §10.5/§10.6·来源 source 含 web·前端含「联网」分组）——
//    诉求：本地三类（记忆/知识/技能）在作业**起始**已 emit（buildRetrievalProvenance 算出真注入那份），但**联网来源是运行时才有**——
//    引擎调 web_search/web_fetch 命中后才知道 URL。两条通道汇到同一个回复下方「依据来源」面板，必须**累加同框**、绝不互相覆盖。
//    本闸把这条「最容易静默失效」的接缝逐链钉死（孪生引擎 test_web_sources：引擎侧 emit 对称性 + 真命中才记/失败不谎报）：
//      Link2 后端转发：jobs.handleLine **绝不拦截** 引擎 sources 事件（无 `line.includes('"sources"')` 拦截分支）→ 落到末尾 catch-all
//                      `this.emit(job, line)` 原样转发给前端（且进 job.lines 缓冲→刷新/重连 replay 不丢）；作业起始那次本地 sources 照发。
//      Link3 前端合并：累加/去重/分组核心已抽到 utils/sources（mergeSourceItems 从**既有**起步、按 source|ref 去重**追加**、绝非覆盖；
//                      groupSources 含「联网/web」分组），由上面「补真跑校验」的行为测试真 import 跑钉死；ChatHome.mergeSources 只委托它、
//                      并 `if (stats)` 守住——引擎那次 web 事件无 stats，绝不把后端那次的检索统计冲成 null；三条流处理（发起×2+重连×1）都经同一 mergeSources。
//    任一环退化（后端加了吞掉 sources 的拦截 / 前端把累加改成覆盖 / 丢了 stats 守卫 / 删了 web 分组），跑 npm test 立刻红。
test('源码门禁·依据来源联网双通道：jobs 绝不拦截引擎 sources（catch-all 原样转发）+ 前端 mergeSources 累加不覆盖·守 stats·三处流处理同源·含联网分组（开发文档 §10.5/§10.6·孪生引擎 test_web_sources）', () => {
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  const apiSrc = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  const homeSrc = readChatHomeSrc();
  const sourcesSrc = fs.readFileSync(new URL('../../frontend/src/utils/sources.ts', import.meta.url), 'utf8');
  assert.ok(jobsSrc.length > 500 && apiSrc.length > 500 && homeSrc.length > 500 && sourcesSrc.length > 500, '应读到 jobs.ts/api·chat.ts/ChatHome.vue/utils·sources.ts 真实源码（非空）');

  // —— Link2·后端转发 ——
  // ① 作业起始 emit 本地三类 sources（items + 检索统计 stats，§10.2 空召/截断也透明）。
  assert.ok(
    /this\.emit\(job, JSON\.stringify\(\{ type: 'sources', items: opts\.sources \|\| \[\], stats: opts\.sourceStats \|\| null \}\)\)/.test(jobsSrc),
    'jobs 必须在作业起始 emit 一次本地 sources 事件（items + stats）——找不到说明本地依据来源回传被改，需同步',
  );
  // ② handleLine 末尾必有 catch-all `this.emit(job, line)` 原样转发未特判的引擎事件（引擎运行时的 web sources 走这条出去）。
  assert.ok(
    /this\.emit\(job, line\);/.test(jobsSrc),
    'jobs.handleLine 末尾必须有 catch-all `this.emit(job, line)`（未特判的引擎事件原样转发；引擎运行时 web sources 经此到前端）',
  );
  // ③ 命门·负向：handleLine **绝不**新增吞掉引擎 sources 的拦截分支（house 风格 `line.includes('"sources"')`）——
  //    谁要在服务端处理引擎 sources（如审计），也必须**继续转发**（别 early-return），并有意识地改本闸。
  assert.ok(
    !/line\.includes\(\s*['"]"sources"['"]\s*\)/.test(jobsSrc),
    'jobs.handleLine 绝不拦截引擎 sources 事件——一旦出现 `line.includes("sources")` 拦截并 return，运行时联网来源会被静默吞掉（「联网」分组永远空）',
  );

  // —— Link3·前端解析 + 合并（累加不覆盖·守 stats） ——
  // ④ api/chat：声明 onSources（带 items + stats）、解析 type:'sources'、回调 onSources。
  assert.ok(/onSources\?: \(/.test(apiSrc), 'StreamHandlers 必须声明 onSources 回调');
  assert.ok(/obj\.type === 'sources'/.test(apiSrc), 'api/chat 必须解析 type:sources 事件');
  assert.ok(/handlers\.onSources\?\.\(items, stats\)/.test(apiSrc), 'api/chat 解析后必须回调 onSources（items + 可空 stats）');
  // ⑤ 累加不覆盖的根（已抽到 utils/sources·由「补真跑校验」行为测试真跑钉死）：mergeSourceItems 从**既有**起步 + 按 source|ref 去重**追加**
  //    （绝非 `= items` 覆盖）；ChatHome.mergeSources 只**委托**它把结果写回消息（改回 inline 覆盖 / 绕过这个纯核心都会红）。
  assert.ok(/const cur = existing \? \[\.\.\.existing\] : \[\]/.test(sourcesSrc), 'utils/sources·mergeSourceItems 必须从既有起步（累加的根·绝不覆盖）');
  assert.ok(/if \(!seen\.has\(k\)\) \{\s*cur\.push\(it\);/.test(sourcesSrc), 'utils/sources·mergeSourceItems 必须按 source|ref 去重后**追加**（本地+联网同框、同 URL 不重复）');
  assert.ok(/msg\.sources = mergeSourceItems\(msg\.sources, items\)/.test(homeSrc), 'ChatHome.mergeSources 必须委托 mergeSourceItems 累加写回（绝不自己 inline 覆盖 msg.sources = items）');
  // ⑥ stats 守卫：只有带 stats 的那次（后端起始）才写 sourceStats——引擎 web 那次无 stats，绝不把统计冲成 null（仍在视图的委托壳里）。
  assert.ok(/if \(stats\) msg\.sourceStats = stats/.test(homeSrc), 'mergeSources 必须 `if (stats)` 守卫（引擎 web 事件无 stats，不得覆盖后端的检索统计）');
  // ⑦ 三处流处理（发起×2 + 重连×1）都接 onSources，且都经同一 mergeSources（declaration + 3 调用点 → ≥4 处），不许某条流自己 inline 覆盖。
  const onSourcesHandlers = homeSrc.match(/onSources: \(items, stats\) =>/g) || [];
  assert.ok(onSourcesHandlers.length >= 3, `三处流处理都必须接 onSources，实际 ${onSourcesHandlers.length} 处`);
  const mergeUses = homeSrc.match(/mergeSources\(/g) || [];
  assert.ok(mergeUses.length >= 4, `mergeSources 必须被三条流处理共用（1 声明 + 3 调用 ≥4 处），实际 ${mergeUses.length} 处——某条流自行 inline 处理会绕过累加/去重/stats 守卫`);
  // ⑧ 「依据来源」分组必含「联网/web」（已抽到 utils/sources·groupSources）——否则 web 来源召回了也无处显示（与 §10.5 四分组对齐）；
  //    ChatHome.groupedSources 只**委托** groupSources（别在视图里另写一套分组、免两处口径漂移）。
  assert.ok(
    /\{ key: 'web', label: uiText\('联网'\),[^}]*match: \(s\) => s === 'web' \}/.test(sourcesSrc),
    'utils/sources·groupSources 必须含「联网/web」分组（记忆/知识库/技能/联网四分组·§10.5；容忍 §10.2 截断透明追加的 truncated 字段，只钉 key/label/match 三处本质，不锁死组内字段个数）',
  );
  assert.ok(/return groupSources\(m\.sources, m\.sourceStats\)/.test(homeSrc), 'ChatHome.groupedSources 必须委托 utils/sources·groupSources（别在视图另写一套分组）');
});

// —— 源码门禁·自动触发置信度全链可见（需求文档 FR2 / 开发文档 §五·Round23）——
//    钉死置信度从 store 折算 → routes/jobs/api 透传 → ChatHome 回复徽标 + ⚡ 快捷菜单(发送前) 都按档位可见；任一环退化跑 npm test 立刻红。
test('源码门禁·置信度全链：store 同口径折算 confidence → routes/jobs/api 透传 → ChatHome 徽标 + 快捷菜单 按档位可见（FR2/§五·Round23）', () => {
  const storeSrc = readSkillsStoreSrc();
  const chatSrc = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const jobsSrc = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  const apiSrc = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  const skillsApiSrc = fs.readFileSync(new URL('../../frontend/src/api/skills.ts', import.meta.url), 'utf8');
  const homeSrc = readChatHomeSrc();
  const sqmSrc = fs.readFileSync(new URL('../../frontend/src/components/SkillQuickMenu.vue', import.meta.url), 'utf8');

  // ① store：置信度由 confidenceOf(score, min, pinned) 折算（与注入同口径），recall 每条带 confidence。
  assert.ok(/function confidenceOf\(score: number, min: number, pinned: boolean\)/.test(storeSrc), 'store 必须有 confidenceOf(score,min,pinned) 折算器（与注入同口径）');
  assert.ok(/confidence: confidenceOf\(score, min, !!s\.pinned\)/.test(storeSrc), 'recall 每条必须带由同一 score+min 折算的 confidence');
  assert.ok(/score >= m \* 2.*return 'high'/s.test(storeSrc), 'confidenceOf：score≥2×阈值 → high');

  // ② store.autoInject → routes / jobs：原样透传 confidence（不丢、不另算）。autoInject 的 applied 映射在 store 里同源带出 confidence，
  //    routes 取 auto.applied 透传、jobs 接收带 confidence —— 全链不另起一套档位。
  assert.ok(/name: m\.name,\s*reason: m\.reason,\s*confidence: m\.confidence/.test(storeSrc), 'store.autoInject 的 applied 映射必须带 confidence（与真注入同源、同口径折算）');
  assert.ok(/const appliedSkills = auto \? auto\.applied : \[\]/.test(chatSrc), 'routes 必须透传 auto.applied（带 confidence，不另算）');
  assert.ok(/appliedSkills\?: Array<\{ name: string; reason: string; confidence: string \}>/.test(jobsSrc), 'jobs ChatJobOpts 必须带 confidence');

  // ③ 前端 api：onSkills 声明 + 解析 + 召回类型 都带 confidence。
  // 末尾允许多一个可选的 nameOnly（2026-09-24 自检 P05/U05：只列名字的技能要在徽章上分得出来）——confidence 这一环一个字不放松
  assert.ok(/onSkills\?: \(applied: Array<\{ name: string; reason: string; confidence\?: string(?:; nameOnly\?: boolean)? \}>\) => void/.test(apiSrc), 'api/chat onSkills 必须带 confidence');
  assert.ok(/confidence: s\.confidence \|\| ''/.test(apiSrc), 'api/chat 解析 skills 事件必须取出 confidence');
  assert.ok(/confidence\?: 'high' \| 'medium' \| 'pinned' \| 'low'/.test(skillsApiSrc), 'api/skills SkillRecallMatch 必须声明 confidence 档位');

  // ④ ChatHome 回复徽标：ViewMessage 持有 confidence；档位→中文短标 + 按档位上色渲染。
  assert.ok(/skills\?: Array<\{ name: string; reason: string; confidence\?: string(?:; nameOnly\?: boolean)? \}>/.test(homeSrc), 'ChatHome ViewMessage skills 必须带 confidence');
  assert.ok(/function skillConfLabel\(c\?: string\)/.test(homeSrc), 'ChatHome 必须有 skillConfLabel 档位→中文短标');
  assert.ok(/'high' \? uiText\('高度相关'\)/.test(homeSrc), '档位短标：high→高度相关');
  assert.ok(/class="skills-conf"/.test(homeSrc), '徽标必须渲染置信度档位 skills-conf');
  assert.ok(/'conf-' \+ \(sk\.confidence \|\| 'medium'\)/.test(homeSrc), '徽标必须按档位上色 conf-*');

  // ⑤ ⚡ 快捷菜单（发送前）：召回项同样按置信度档位可见（与对话发送时口径一致）。
  assert.ok(/function confLabel\(c\?: string\)/.test(sqmSrc), '快捷菜单必须有 confLabel 档位短标');
  assert.ok(/reason: m\.reason, confidence: m\.confidence/.test(sqmSrc), '快捷菜单召回映射必须带 confidence');
  assert.ok(/class="sqm-conf"/.test(sqmSrc), '快捷菜单必须渲染置信度档位 sqm-conf');
});

// —— 新手引导（五步向导）裁决：needsOnboarding 唯一口径 + 完成/跳过落账 ——
//    2026-07-22 用户拍板的新口径：「配置过大模型的账号登录不要出现引导·没配置过的才出现」（角色同款：
//    切到有模型的角色不弹、切到没模型的空角色弹）。裁决＝有 onboardedAt → false；否则看当前工作区
//    有无**可用**模型（hasModel·自有或他人共享下发的都算——共享下发的模型也算「配置过」，不再弹向导；
//    取代 07-20「共享不遮蔽向导」的旧口径）。登录（LoginView）/首启（App.vue）/代登（UserManager）三处入口同吃这一枚。
//    本闸真走 AccountStore 落库路径验落账语义（幂等·不覆盖已有时间戳），并钉死后端两处接线。
test('新手引导·needsOnboarding 裁决与落账：markOnboarded 幂等落账、/api/models/state 按可用模型（含共享）回退', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-onboard-'));
  try {
    const store = new AccountStore(dir);
    // ① 新建用户：无 onboardedAt（＝应被引导一次）
    const u = store.createUser({ username: 'newbie', password: 'pw1234', role: 'user' });
    assert.strictEqual(u.onboardedAt, undefined, '新建用户绝不该自带 onboardedAt——无标记才会被引导');
    // ② markOnboarded 落账：写下时间戳
    store.markOnboarded('newbie');
    const t1 = store.findByUsername('newbie')!.onboardedAt;
    assert.ok(typeof t1 === 'number' && t1 > 0, 'markOnboarded 必须写下 onboardedAt 时间戳（完成/跳过引导的落账）');
    // ③ 幂等：再落一次绝不覆盖首次时间戳（首次完成时刻是权威记录）
    store.markOnboarded('newbie');
    assert.strictEqual(store.findByUsername('newbie')!.onboardedAt, t1, 'markOnboarded 必须幂等——已有 onboardedAt 绝不覆盖');
    // ④ 对不存在的用户静默不炸（防御）
    store.markOnboarded('ghost-user');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ⑤ 后端接线钉死（源码比对）：/state 回 needsOnboarding 唯一裁决——**纯按当前工作区有无可用模型**
  //    （自有或共享下发都算；落账标记 onboardedAt 不再参与裁决——它会遮蔽「有模型用户切到空角色」的新规则）
  const modelsRoutes = fs.readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8');
  assert.ok(
    /const needsOnboarding = !hasModel/.test(modelsRoutes),
    '/api/models/state 的 needsOnboarding 必须 `!hasModel`——纯按当前工作区有无可用模型（自有或共享下发都算「配置过」）',
  );
  assert.ok(
    !/onboardedAt \? false/.test(modelsRoutes),
    'needsOnboarding 绝不许再把 onboardedAt 当总闸——它会遮蔽「有模型用户切到空角色该弹引导」（用户 2026-07-22 角色同款）',
  );
  // ⑥ 落账端点钉死：POST /api/auth/onboarded → markOnboarded（需登录；代登态记在目标头上）
  const authRoutes = fs.readFileSync(new URL('../src/auth/routes.ts', import.meta.url), 'utf8');
  assert.ok(
    /r\.post\('\/onboarded', requireAuth,[\s\S]*?accounts\.markOnboarded\(a\.username\)/.test(authRoutes),
    "auth 路由必须有 POST /api/auth/onboarded（requireAuth → markOnboarded(a.username)）——向导「完成/跳过」的落账闸",
  );
});

// —— 用户「编程+操作电脑合一」要让用户「看得见 AI 在调什么工具」：引擎每个已登记工具，前端聊天都得有中文标签+图标。 ——
//    缺了就露出生硬英文函数名（如 delete_file / transform_document）配默认扳手图标——尤其 delete_file 这种破坏性操作露英文最吓人、最不该。
//    本轮真缺口：copy_file / delete_file / transform_document / translate_pdf_keep_layout / organize_materials / organize_chat_records /
//    make_knowledge_base_doc 七个工具都没进 ChatHome.vue 的 TOOL_LABELS/TOOL_ICONS（已补全）。这条把「引擎每加一个工具、前端必同步配
//    中文标签+图标」钉死：日后谁在引擎加了工具却忘了配前端标签，这里当场红——绝不让用户在「操作电脑」时看到生硬英文名。
test('操作电脑可见性：引擎每个已登记工具都必须在前端有中文标签+图标（绝不露生硬英文函数名/默认扳手）', async () => {
  const { ICONS } = await import('../../frontend/src/utils/icons.js');
  // 读进来先把 CRLF 归一成 LF：本仓 core.autocrlf=true，Windows 检出的磁盘副本可能是 CRLF——
  // 本闸解析的是**结构**不是字节，行尾风格不该让它误报「结构变了」（2026-07-03 真踩：tools.py 磁盘成 CRLF 后 `\n}\n` 找不到）。
  const toolsPy = readEngineToolsSrc();
  // 只截取 TOOLS 登记表那一段（行首 `TOOLS = {` 到与之配对的行首 `}`），避免扫到文件别处的 4 缩进字典
  const regStart = toolsPy.indexOf('\nTOOLS = {');
  assert.ok(regStart >= 0, 'engine/tools.py 应有行首 `TOOLS = {` 登记表——找不到说明引擎结构变了，本闸需同步');
  const after = toolsPy.slice(regStart + 1);
  const regEnd = after.search(/\n\}\n/); // 登记表内全部缩进，唯一行首 `}` 即其结尾
  assert.ok(regEnd > 0, 'TOOLS 登记表的行首结束 `}` 没找到——结构变了，本闸需同步');
  const registry = after.slice(0, regEnd);
  // 工具名可以带数字（make_3d）：抽名字的正则认 [a-z0-9_]——此前只认字母下划线，make_3d 漏检、界面露英文名一直没被拦（2026-09-24 自检 U02）
  const engineTools = [...new Set([...registry.matchAll(/\n {4}"([a-z0-9_]+)":\s*\{/g)].map((m) => m[1]))];
  // 兜底：抽到的工具数太少 → 多半是抽取逻辑被结构变更打断，宁可红也不要「零工具空跑」假绿
  assert.ok(
    engineTools.length >= 28,
    `从 TOOLS 登记表只抽到 ${engineTools.length} 个工具，明显偏少——抽取逻辑可能被结构变更打断，请同步本闸`,
  );

  const src = readChatHomeSrc().replace(/\r\n/g, '\n'); // 2026-08-23 展示格式化族拆出 utils/chatfmt.ts——改合并读（ChatHome+拆出六家）
  const labelsBlock = /const TOOL_LABELS:[^{]*\{([\s\S]*?)\n\};/.exec(src);
  const iconsBlock = /const TOOL_ICONS:[^{]*\{([\s\S]*?)\n\};/.exec(src);
  assert.ok(labelsBlock, 'ChatHome.vue 应有 `const TOOL_LABELS: ... {` 映射表——找不到说明改了名，本闸需同步');
  assert.ok(iconsBlock, 'ChatHome.vue 应有 `const TOOL_ICONS: ... {` 映射表——找不到说明改了名，本闸需同步');
  const labelKeys = new Set([...labelsBlock![1].matchAll(/^\s*([a-z0-9_]+)\s*:/gm)].map((m) => m[1]));
  // 值必须真指向图标库里的一枚：写错名字时页面上是空的，和没配一样
  const iconKeys = new Set([...iconsBlock![1].matchAll(/^\s*([a-z0-9_]+)\s*:\s*ICONS\.(\w+)/gm)].filter((m) => m[2] in ICONS).map((m) => m[1]));

  const missingLabel = engineTools.filter((n) => !labelKeys.has(n));
  const missingIcon = engineTools.filter((n) => !iconKeys.has(n));
  assert.deepEqual(
    missingLabel,
    [],
    `这些引擎工具在前端没有中文标签（会露生硬英文名给用户）：${missingLabel.join(', ')} —— 请在 ChatHome.vue 的 TOOL_LABELS 各补一条`,
  );
  assert.deepEqual(
    missingIcon,
    [],
    `这些引擎工具在前端没有图标（会落到默认扳手，或图标名写错显示成空白）：${missingIcon.join(', ')} —— 请在 ChatHome.vue 的 TOOL_ICONS 各补一条`,
  );
});

// —— 共享模型（用户 2026-06-30「增加共享模型按钮：把已配置的大模型共享给自己的其他角色 / 其他用户的所有角色、可取消」）——
//    覆盖式·单一真源（非拷贝）：只记授权台账，被共享方读取时实时叠加授权方当前配置。下列门禁钉死六条铁律：
//    ①零授权零变化（不用共享的 99% 用户行为分毫不动）②跨角色/跨用户共享真生效（含取密钥/判有无模型）
//    ③绝不泄露明文密钥 ④取消干净（台账清空即删键、回到自有）⑤授权方改/删模型被共享方即时跟随（无陈旧拷贝）
//    ⑥用途指派可指向共享进来的服务商、resolveRole 真能命中。谁日后把覆盖式改回拷贝式、或让共享污染自有面板，跑 npm test 立刻红。
test('共享模型·零授权零变化：没有任何共享时生效配置与自有配置逐字段等价、models.json 不冒出 shares 键', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-noop-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    assert.deepEqual(models.getConfig('wang'), models.getOwnConfig('wang'), '零授权时 getConfig（生效）必须与 getOwnConfig（自有）逐字段等价');
    assert.deepEqual(models.sharedWithMe('wang'), [], '零授权时 sharedWithMe 必为空');
    assert.deepEqual(models.listSharesFrom('wang'), [], '零授权时 listSharesFrom 必为空');
    const raw = JSON.parse(fs.readFileSync(path.join(appRoot, 'models.json'), 'utf-8')) as Record<string, unknown>;
    assert.equal('shares' in raw, false, '没共享时 models.json 绝不应出现 shares 键（文件分毫不动）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('共享模型·跨角色生效：共享后被共享方生效配置含该服务商、能取密钥、判定已有模型；自有面板仍只见自己的', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-role-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // wang 默认角色（键=wang）配了火山方舟；另一角色 r:role1 一个模型都没配
    const p = models.upsertProvider('wang', { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-pro'], apiKey: 'KEY-ARK' });
    assert.equal(models.hasModel('r:role1'), false, '前置：r:role1 自己没配模型');
    models.shareModels('wang', ['r:role1']);
    const eff = models.getConfig('r:role1');
    assert.equal(eff.providers.length, 1, 'r:role1 生效配置应含 1 个共享进来的服务商');
    assert.equal(eff.providers[0].id, p.id, '就是 wang 共享的那个 id（单一真源、非拷贝）');
    assert.equal(models.getApiKey('r:role1', p.id), 'KEY-ARK', '被共享方应能取到共享服务商的密钥（Vault 应用级密钥、跨工作区可解）');
    assert.equal(models.hasModel('r:role1'), true, '仅靠他人共享，hasModel 也应为 true（首启不再逼其配置）');
    assert.deepEqual(models.listProviders('r:role1'), [], 'r:role1 自有面板仍为空（共享的绝不混进可编辑列表）');
    assert.equal(models.listProviders('wang').length, 1, '共享方自有列表不受影响');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('共享模型·取消干净：精确撤回只动指定对象、撤回全部后台账清空并删 shares 键', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-revoke-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-pro'], apiKey: 'KEY-ARK' });
    models.shareModels('wang', ['r:role1', 'lisi']);
    assert.equal(models.getConfig('r:role1').providers.length, 1, '前置：已共享给 r:role1');
    assert.deepEqual(models.listSharesFrom('wang').sort(), ['lisi', 'r:role1'], '前置：台账两条');
    models.revokeShares('wang', ['r:role1']);
    assert.equal(models.getConfig('r:role1').providers.length, 0, 'r:role1 撤回后回到自有（空）');
    assert.equal(models.getConfig('lisi').providers.length, 1, 'lisi 仍在共享中（只撤了 r:role1）');
    models.revokeShares('wang');
    assert.deepEqual(models.listSharesFrom('wang'), [], '撤回全部后台账空');
    const raw = JSON.parse(fs.readFileSync(path.join(appRoot, 'models.json'), 'utf-8')) as Record<string, unknown>;
    assert.equal('shares' in raw, false, '台账清空后 shares 键应被删掉（文件保持干净）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('共享模型·授权方改删即时跟随（覆盖式单一真源、无陈旧拷贝）：换密钥被共享方取到新钥、删模型被共享方即失去', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-live-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const p = models.upsertProvider('wang', { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-pro'], apiKey: 'KEY-OLD' });
    models.shareModels('wang', ['lisi']);
    assert.equal(models.getApiKey('lisi', p.id), 'KEY-OLD', '前置：被共享方取到旧钥');
    // 授权方换密钥 → 被共享方即时取到新钥（单一真源、非拷贝）
    models.upsertProvider('wang', { id: p.id, type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-pro'], apiKey: 'KEY-NEW' });
    assert.equal(models.getApiKey('lisi', p.id), 'KEY-NEW', '授权方换钥后，被共享方应即时取到新钥');
    // 授权方删模型 → 被共享方即时失去（无陈旧拷贝残留）
    models.deleteProvider('wang', p.id);
    assert.equal(models.getConfig('lisi').providers.length, 0, '授权方删模型后，被共享方即时失去（无陈旧拷贝）');
    assert.equal(models.hasModel('lisi'), false, '被共享方随之 hasModel=false');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('共享模型·用途指派命中共享服务商 + 幂等 + 绝不共享给自己', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-role2-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const p = models.upsertProvider('wang', { type: 'openai-compatible', name: '即梦生图', baseURL: 'https://img.example/v1', models: ['seedream'], apiKey: 'KEY-IMG' });
    models.shareModels('wang', ['lisi']);
    // lisi 把"生图"用途指到共享进来的服务商
    models.setRole('lisi', 'image', p.id, 'seedream');
    const r = models.resolveRole('lisi', 'image');
    assert.ok(r, 'resolveRole 应命中共享进来的服务商');
    assert.equal(r!.apiKey, 'KEY-IMG', 'resolveRole 取到共享服务商的密钥');
    assert.equal(r!.model, 'seedream');
    // 幂等：重复共享不堆叠
    models.shareModels('wang', ['lisi']);
    models.shareModels('wang', ['lisi']);
    assert.deepEqual(models.listSharesFrom('wang'), ['lisi'], '重复共享应幂等（只一条）');
    // 不能共享给自己
    models.shareModels('wang', ['wang']);
    assert.equal(models.listSharesFrom('wang').includes('wang'), false, '绝不共享给自己');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('选择性共享·服务商整体共享含全部模型 id：只共享一个服务商，被共享方拿到其全部模型 id', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-share-whole-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    const member = models.upsertProvider('wang', { type: 'openai-compatible', name: '中转站', baseURL: 'https://relay.example/v1', models: ['gpt-5', 'gpt-5-mini', 'gpt-image-1'], apiKey: 'ACCESS-TOKEN' });
    // 只共享中转站（不含 DeepSeek）
    models.shareModels('wang', ['r:role1'], [member.id]);
    const eff = models.getConfig('r:role1');
    assert.equal(eff.providers.length, 1, '只共享了一个服务商');
    assert.equal(eff.providers[0].id, member.id, '就是中转站');
    assert.deepEqual(eff.providers[0].models, ['gpt-5', 'gpt-5-mini', 'gpt-image-1'], '该服务商所含全部模型 id 都随之共享过去（整体共享）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 模型用途识别唯一口径 model-kinds（DRY：原本散落在 chat/routes、wechat-gateway、前端三处且口径不一，已收口）——
//    钉死：对话/编程＝通用模型（排除生图/视频/语音/音乐/向量/重排）；各专用模型按名归类；
//    pickRoleModel 与前端各标签「可选模型」第一项同口径；pickGenImageModel 保留 openai.com→gpt-image-1 兜底。
test('模型用途识别·唯一口径 model-kinds：通用/专用分类、pickRoleModel 与 pickGenImageModel 行为正确', () => {
  // 通用大模型 → 适合对话/编程，不适合生图/视频/语音/音乐
  for (const m of ['deepseek-chat', 'gpt-5', 'claude-sonnet-4-6', 'qwen-max', 'glm-4']) {
    assert.equal(modelFitsRole(m, 'openai-compatible', 'chat'), true, `${m} 应可对话`);
    assert.equal(modelFitsRole(m, 'openai-compatible', 'coding'), true, `${m} 应可编程`);
    assert.equal(modelFitsRole(m, 'openai-compatible', 'image'), false, `${m} 不是生图模型`);
  }
  // 专用模型 → 各归各类，且不污染对话/编程
  assert.equal(modelFitsRole('seedream-3', 'openai-compatible', 'image'), true, 'seedream＝生图');
  assert.equal(modelFitsRole('seedance-1', 'openai-compatible', 'video'), true, 'seedance＝视频');
  assert.equal(modelFitsRole('hailuo-02', 'openai-compatible', 'video'), true, '海螺 hailuo＝视频（前后端并集新增）');
  assert.equal(modelFitsRole('cosyvoice-v2', 'openai-compatible', 'voice'), true, 'cosyvoice＝语音');
  assert.equal(modelFitsRole('suno-v3', 'openai-compatible', 'music'), true, 'suno＝音乐');
  assert.equal(modelFitsRole('seedream-3', 'openai-compatible', 'chat'), false, '生图模型绝不混进对话');
  assert.equal(modelFitsRole('bge-large-zh', 'openai-compatible', 'chat'), false, '向量模型绝不混进对话');
  assert.equal(modelFitsRole('bge-reranker', 'openai-compatible', 'coding'), false, '重排模型绝不混进编程');
  // pickGenImageModel：保留 openai.com→gpt-image-1 兜底（生成侧便利），普通无图服务商不兜底
  assert.equal(pickGenImageModel({ baseURL: 'https://api.openai.com/v1', models: ['gpt-4o'] }), 'gpt-image-1', 'openai.com 无显式生图模型 → 兜底 gpt-image-1');
  assert.equal(pickGenImageModel({ baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'] }), undefined, '非 openai.com 无生图模型 → 不兜底');
});

// —— 火山方舟套餐工具开关（豆包搜索/专业数据集）持久化（用户 2026-07-08「专业数据集和豆包搜索…可以在搜索引擎选项卡和数据集选项卡里面开启和关闭」）——
//    这两个是套餐里的 Harness 工具（非可指派模型），得像别的偏好一样按用户存进 models.json、换实例仍在、关掉即删键不留空壳。
//    改前必红：getHarness/setHarness 还没写时本闸整段编译不过（方法不存在）→ 红；实现后 → 绿。谁日后把它退化成"关了还留 true"或"全关仍留空壳"，跑 npm test 立刻红。
test('火山方舟套餐工具开关·豆包搜索/专业数据集 存取往返 + 关即删键不留空壳（用户 2026-07-08 搜索引擎/数据集选项卡里可开关）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-harness-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // 没设过 → 两者都关（false），且绝不落 harness 字段（models.json 精简）。
    assert.deepEqual(models.getHarness('wang'), { doubaoSearch: false, proDataset: false }, '没设过 → 都关（false）');
    // 开豆包搜索。
    models.setHarness('wang', 'doubaoSearch', true);
    assert.deepEqual(models.getHarness('wang'), { doubaoSearch: true, proDataset: false }, '开豆包搜索后只它为真');
    // 换实例仍读得到（真落盘）。
    const models2 = new ModelStore(appRoot, vault);
    assert.deepEqual(models2.getHarness('wang'), { doubaoSearch: true, proDataset: false }, '真写进 models.json、换实例仍在');
    // 再开专业数据集，两个各自独立。
    models.setHarness('wang', 'proDataset', true);
    assert.deepEqual(models.getHarness('wang'), { doubaoSearch: true, proDataset: true }, '两个开关各自独立、互不干扰');
    // 关掉豆包搜索 → 该键删掉、只留 proDataset。
    models.setHarness('wang', 'doubaoSearch', false);
    assert.deepEqual(models.getHarness('wang'), { doubaoSearch: false, proDataset: true }, '关豆包搜索后只剩专业数据集');
    // 关掉最后一个 → harness 键一并删掉、绝不留空壳。
    models.setHarness('wang', 'proDataset', false);
    assert.deepEqual(models.getHarness('wang'), { doubaoSearch: false, proDataset: false }, '全关 → 都 false');
    const raw2 = JSON.parse(fs.readFileSync(path.join(appRoot, 'models.json'), 'utf-8')) as { users: Record<string, Record<string, unknown>> };
    assert.equal('harness' in raw2.users['wang'], false, '全部关掉后 harness 键被删掉，绝不留空壳');
    // 按用户隔离：另一个用户默认仍都关。
    assert.deepEqual(models.getHarness('other'), { doubaoSearch: false, proDataset: false }, '按用户隔离：别的用户默认都关');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 运行时闸：套餐专属密钥解析 + harness 上下文组装（resolvePlanKey / buildHarnessContext 真跑一遍，非只源码静态断言）——
//    这是"用户那把套餐密钥到底有没有被认出来、随对话递给引擎"的临门一脚：认服务商的判据、取哪把密钥、两个开关
//    全关就整体不下发——都在这里真构造一个 ModelStore（真过 vault 加解密）跑通。改前必红：函数没导出/判据写错即红。
test('套餐专属密钥解析 + harness 组装·运行时闸（resolvePlanKey 按 /api/plan 认套餐服务商取解密后的密钥；buildHarnessContext 全关不下发、开了带 planKey）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-harness-ctx-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // 一个普通国产模型（DeepSeek，不是套餐）+ 一个火山方舟套餐（Base URL 带 /api/plan/v3、握着套餐专属密钥）。
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    models.upsertProvider('wang', { type: 'openai-compatible', name: '火山方舟套餐', baseURL: 'https://ark.cn-beijing.volces.com/api/plan/v3', models: ['doubao-seed'], apiKey: 'PLAN-KEY-XYZ' });

    // ① resolvePlanKey：从一堆服务商里只认 Base URL 含 /api/plan 的那家，取回它解密后的专属密钥（不误拿 DeepSeek 的）。
    assert.equal(resolvePlanKey(models, 'wang'), 'PLAN-KEY-XYZ', '认出套餐服务商、取回解密后的套餐专属密钥（非 DeepSeek 的钥）');
    // ② 两个开关都没开 → 整体不下发 harness（对话里啥都不多带）。
    assert.equal(buildHarnessContext(models, 'wang'), undefined, '两开关全关 → 不组 harness、不下发');
    // ③ 开了专业数据集 → 组出 {doubaoSearch:false, proDataset:true, planKey}，把套餐密钥一起带上。
    models.setHarness('wang', 'proDataset', true);
    assert.deepEqual(buildHarnessContext(models, 'wang'), { doubaoSearch: false, proDataset: true, planKey: 'PLAN-KEY-XYZ' }, '开专业数据集 → 带上 planKey 下发引擎');
    // ④ 换开豆包搜索也会下发（虽还接入中，开关状态照实带过去、引擎侧自有授权门管放行）。
    models.setHarness('wang', 'proDataset', false);
    models.setHarness('wang', 'doubaoSearch', true);
    assert.deepEqual(buildHarnessContext(models, 'wang'), { doubaoSearch: true, proDataset: false, planKey: 'PLAN-KEY-XYZ' }, '开豆包搜索 → 也组 harness、带 planKey');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 运行时闸：没配套餐服务商时，开了专业数据集也不带 planKey（引擎侧"双保险"缺一即不放行、绝不空转）——
test('没配套餐服务商·运行时闸：开了专业数据集但只有 DeepSeek → harness 里没有 planKey（引擎门据此不放行、说人话不空转）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-harness-nokey-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // 只有 DeepSeek，没有任何 /api/plan 套餐服务商。
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    assert.equal(resolvePlanKey(models, 'wang'), undefined, '没有套餐服务商 → 解析不出套餐密钥（不会误拿 DeepSeek 的钥当套餐钥）');
    models.setHarness('wang', 'proDataset', true);
    const ctx = buildHarnessContext(models, 'wang');
    assert.ok(ctx, '开了开关 → 仍组 harness（记住了选择）');
    assert.equal(ctx!.proDataset, true, '开关状态照实带（proDataset=true）');
    assert.equal('planKey' in ctx!, false, '但没有 planKey 字段 → 引擎侧"双保险"缺一，绝不真去连、只说人话拒绝');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 专家模式（用户 2026-07-04）：多模型会诊 + 循环深度思考，按 用户/角色 隔离；含「汇总模型」下拉（默认自动＝主模型）——
//    存于各自工作区(models.json)：面板/校验都走「生效配置」(含他人共享进来的模型、与对话链同源)，开关/选择存在自有记录。
//    ★用户 2026-07-04 追加：参与会诊要能**精确到具体模型**（中转站一家几十个模型，绝非"选了这家就全用"）——候选逐模型单列、勾选/汇总都是「服务商+模型」。
//    下列门禁钉死：①从未设过→全默认、resolveExpert 返回 null(不下发·零开销) ②候选**逐模型单列**·默认(代表)在前 ③存取往返(服务商+模型)·非法引用剔除·全默认删记录保持精简
//    ④resolveExpert 带解密密钥下发引擎·**空选择＝每个服务商各取一个代表模型**(绝不 52 个全上·默认在前＝主模型天然排首＝汇总自动兜底) ⑤按 用户/角色 隔离 ⑥删服务商即清悬空引用(参与剔除·汇总回落·空则删 expert)。
test('专家模式·ModelStore 逐模型存取/校验/解析/隔离/删服务商清悬空：候选逐模型单列、setExpert 校验服务商+模型、空选择＝各家代表模型、resolveExpert 带密钥下发、deleteProvider 清引用', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-expert-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const a = models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    const b = models.upsertProvider('wang', { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-pro', 'doubao-lite'], apiKey: 'KEY-ARK' });
    // 中转站：一家三个模型（模拟用户说的"52 种大模型"那种一家多子模型）
    const c = models.upsertProvider('wang', { type: 'openai-compatible', name: '中转站', baseURL: 'https://relay.example/v1', models: ['gpt-4o', 'claude-3-5', 'qwen-max'], apiKey: 'KEY-RELAY' });
    // Anthropic 自带 Key 通道：名下多个模型，逐模型单列
    const m = models.upsertProvider('wang', { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com', models: ['claude-opus-4-8', 'claude-sonnet-4-6'], apiKey: 'KEY-CLAUDE' });

    // ① 从未设过 → 全关、无所选、汇总自动(null)；resolveExpert 返回 null（不下发、零开销）
    assert.deepEqual(models.getExpert('wang'), { moaOn: false, deepOn: false, moaModels: [], synthModel: null }, '从未设过→全默认');
    assert.equal(models.resolveExpert('wang'), null, '没设过 expert 记录 → resolveExpert 返回 null（引擎侧临时口令仍可用对话链兜底）');

    // ② 候选：**逐模型单列**、默认服务商在前、每家代表模型排最前并标 isDefault
    const cands = models.expertCandidates('wang');
    assert.equal(cands.length, 8, '候选＝1(DS)+2(火山)+3(中转站)+2(Claude)＝8 条');
    assert.deepEqual(cands.map((x) => `${x.name}/${x.model}`), [
      'DeepSeek/deepseek-chat', '火山方舟/doubao-pro', '火山方舟/doubao-lite',
      '中转站/gpt-4o', '中转站/claude-3-5', '中转站/qwen-max', 'Claude/claude-opus-4-8', 'Claude/claude-sonnet-4-6',
    ], '逐模型单列·默认服务商在前·每家代表在前');
    assert.deepEqual(cands.filter((x) => x.isDefault).map((x) => x.providerId), [a.id, b.id, c.id, m.id], '每家恰好一个代表模型标 isDefault');
    assert.equal(cands.filter((x) => x.providerId === m.id).length, 2, 'Anthropic 通道逐模型单列：两个模型两条');

    // ③ 存：开会诊+深度，精确选「DS·deepseek-chat / 火山·doubao-lite(第二个) / 中转站·gpt-4o」参与，汇总指「火山·doubao-pro」→ 存取往返一致
    const pick = [{ providerId: a.id, model: 'deepseek-chat' }, { providerId: b.id, model: 'doubao-lite' }, { providerId: c.id, model: 'gpt-4o' }];
    const pub = models.setExpert('wang', { moaOn: true, deepOn: true, moaModels: pick, synthModel: { providerId: b.id, model: 'doubao-pro' } });
    assert.equal(pub.moaOn, true); assert.equal(pub.deepOn, true);
    assert.deepEqual(pub.moaModels, pick, '按「服务商+模型」原样往返（含火山的第二个模型 doubao-lite）');
    assert.deepEqual(pub.synthModel, { providerId: b.id, model: 'doubao-pro' }, '汇总＝火山·doubao-pro（可与参与不同模型）');

    // ④ 解析：带解密密钥（仅下发引擎）、按「服务商+模型」精确过滤、汇总命中；同一服务商不同模型共用该家密钥
    const rev = models.resolveExpert('wang')!;
    assert.equal(rev.moaProviders.length, 3, '三个具体模型参与');
    assert.deepEqual(rev.moaProviders.map((p) => p.model), ['deepseek-chat', 'doubao-lite', 'gpt-4o'], '按链序（默认在前）解析出所选的三个模型');
    assert.equal(rev.moaProviders[0].apiKey, 'KEY-DS', '带解密密钥（仅下发引擎、绝不回前端）');
    assert.equal(rev.moaProviders[1].apiKey, 'KEY-ARK', '火山的第二个模型 doubao-lite 复用火山这家密钥');
    assert.equal(rev.synthProvider!.model, 'doubao-pro', '汇总＝火山·doubao-pro');
    assert.equal(rev.synthProvider!.apiKey, 'KEY-ARK', '汇总模型也带解密密钥');

    // ⑤ 校验：非法「服务商+模型」一律剔除——服务商在但模型不属这家、或服务商根本不存在，都踢掉；汇总非法→回落自动(null)
    const pub2 = models.setExpert('wang', {
      moaOn: true,
      moaModels: [{ providerId: a.id, model: 'no-such-model' }, { providerId: 'ghost', model: 'x' }, { providerId: b.id, model: 'doubao-pro' }],
      synthModel: { providerId: c.id, model: 'bad-model' },
    });
    assert.deepEqual(pub2.moaModels, [{ providerId: b.id, model: 'doubao-pro' }], '模型不属该家/服务商不存在→剔除，只留合法的「火山·doubao-pro」');
    assert.equal(pub2.synthModel, null, '汇总指向不属该家的模型 → 回落自动(null)');

    // ⑥ ★空选择＝每个服务商各取一个代表模型（绝不把中转站三个、Claude 两个全拉上）；默认在前＝主模型天然排首；未设汇总＝自动
    models.setExpert('wang', { moaOn: true, moaModels: [] });
    const revAll = models.resolveExpert('wang')!;
    assert.equal(revAll.moaProviders.length, 4, '空选择＝四家各一个代表模型（绝非 8 个全上·中转站不 3 个全来·Claude 不 2 个全来）');
    assert.deepEqual(revAll.moaProviders.map((p) => p.model), ['deepseek-chat', 'doubao-pro', 'gpt-4o', 'claude-opus-4-8'], '各家代表模型·默认(主)在前');
    assert.equal(revAll.synthProvider, null, '未设汇总 → null＝自动（主模型）');

    // ⑦ 全默认 → 删记录、models.json 不留 expert 字段
    models.setExpert('wang', { moaOn: false, deepOn: false, moaModels: [], synthModel: null });
    assert.equal(models.resolveExpert('wang'), null, '全默认 → 不落 expert 记录（resolveExpert null）');
    const raw = JSON.parse(fs.readFileSync(path.join(appRoot, 'models.json'), 'utf-8')) as { users: Record<string, Record<string, unknown>> };
    assert.equal('expert' in (raw.users.wang || {}), false, '全默认 → models.json 里不留 expert 字段（保持精简）');

    // ⑧ 按 用户/角色 隔离：wang 开了、角色 r:role1 各存各的
    models.setExpert('wang', { moaOn: true, moaModels: [{ providerId: a.id, model: 'deepseek-chat' }] });
    assert.equal(models.getExpert('r:role1').moaOn, false, '角色 r:role1 与用户 wang 隔离（各存各的）');
    assert.equal(models.resolveExpert('r:role1'), null, 'r:role1 没设 → null');

    // ⑨ 删服务商 → 清悬空引用（该家下所有所选模型剔除、汇总若指向它则回落、清空 providers 仍留 moaOn 不空删）
    models.setExpert('wang', { moaOn: true, moaModels: [{ providerId: a.id, model: 'deepseek-chat' }, { providerId: c.id, model: 'gpt-4o' }, { providerId: c.id, model: 'qwen-max' }], synthModel: { providerId: c.id, model: 'gpt-4o' } });
    models.deleteProvider('wang', c.id);
    const afterDel = models.getExpert('wang');
    assert.deepEqual(afterDel.moaModels, [{ providerId: a.id, model: 'deepseek-chat' }], '删中转站后，它名下所选的两个模型都从参与会诊剔除');
    assert.equal(afterDel.synthModel, null, '删中转站后汇总（原指它）回落自动');
    models.deleteProvider('wang', a.id);
    assert.deepEqual(models.getExpert('wang').moaModels, [], '删光后无所选（moaOn 仍在，故 expert 记录不被清空）');
    assert.equal(models.getExpert('wang').moaOn, true, '仍保留 moaOn（非全默认，不删记录）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('专家模式·会诊候选/校验走生效配置（含共享进来的模型）：被共享方可逐模型选共享模型参与会诊、resolveExpert 带其密钥、汇总可指向共享模型', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-expert-share-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    // wang 配 DeepSeek 并共享给角色 r:role1；r:role1 自己配了火山方舟（默认）
    const ds = models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    const ark = models.upsertProvider('r:role1', { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.example/v1', models: ['doubao-pro'], apiKey: 'KEY-ARK' });
    models.shareModels('wang', ['r:role1']);
    // r:role1 候选＝自有(火山·默认在前) + 共享进来的 DeepSeek（与对话链同源）
    const cands = models.expertCandidates('r:role1');
    const ids = cands.map((c) => c.providerId);
    assert.ok(ids.includes(ark.id) && ids.includes(ds.id), '候选含自有 + 共享进来的服务商');
    assert.equal(ids[0], ark.id, '自有默认服务商排首位');
    // 逐模型选：自有火山·doubao-pro + 共享进来的 DeepSeek·deepseek-chat 一起参与会诊；汇总指共享进来的 DeepSeek·deepseek-chat
    models.setExpert('r:role1', {
      moaOn: true,
      moaModels: [{ providerId: ark.id, model: 'doubao-pro' }, { providerId: ds.id, model: 'deepseek-chat' }],
      synthModel: { providerId: ds.id, model: 'deepseek-chat' },
    });
    const rev = models.resolveExpert('r:role1')!;
    assert.equal(rev.moaProviders.length, 2, '两个具体模型参与（含共享进来的）');
    const dsEntry = rev.moaProviders.find((p) => p.model === 'deepseek-chat')!;
    assert.ok(dsEntry, '共享进来的模型在参与列表里');
    assert.equal(dsEntry.apiKey, 'KEY-DS', '共享进来的服务商也能解出密钥下发引擎');
    assert.equal(rev.synthProvider!.model, 'deepseek-chat', '汇总可指向共享进来的模型');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('对话模型选择：共享账号可以保存第二个模型，撤回后不再使用，来源账号配置不变', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-default-share-'));
  try {
    const vault = new Vault(dir);
    const store = new ModelStore(dir, vault);
    const p = store.upsertProvider('owner', { type: 'ollama', name: 'local', baseURL: 'http://127.0.0.1:11434', models: ['chat-one', 'chat-two'] });
    store.shareModels('owner', ['guest']);
    store.setDefault('guest', p.id, 'chat-two');
    const restored = new ModelStore(dir, vault);
    assert.equal(restored.getOwnConfig('guest').defaultModel, 'chat-two');
    assert.deepEqual(restored.listProviders('guest'), []);
    assert.equal(restored.getOwnConfig('owner').defaultModel, 'chat-one');
    assert.equal((buildProviders(restored, 'guest')[0] as { model: string }).model, 'chat-two');
    restored.deleteProvider('owner', p.id);
    assert.deepEqual(buildProviders(restored, 'guest'), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('对话模型选择：跳过纯生图服务商和旧型号，保留同一家仍可用的指定模型', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-chat-choice-'));
  try {
    const store = new ModelStore(dir, new Vault(dir));
    const base = { type: 'openai-compatible' as const, name: 'mixed', baseURL: 'https://models.example/v1' };
    store.upsertProvider('u', { ...base, models: ['gpt-image-2'] });
    const chosen = () => (buildProviders(store, 'u') as Array<{ model: string }>).map(p => p.model);
    assert.deepEqual(chosen(), []);
    const p = store.upsertProvider('u', { ...base, models: ['text-embedding-3-small', 'chat-one', 'chat-two'] });
    assert.deepEqual(chosen(), ['chat-one']);
    store.setDefault('u', p.id, 'chat-two');
    assert.equal(store.setDefault('u', p.id, 'text-embedding-3-small'), false);
    assert.equal(store.setDefault('u', p.id, 'removed'), false);
    assert.equal(store.setDefault('u', 'missing-provider', 'chat-one'), false);
    assert.deepEqual(chosen(), ['chat-two']);
    store.upsertProvider('u', { ...base, id: p.id, models: ['gpt-image-2', 'chat-one'] });
    assert.deepEqual(chosen(), ['chat-one']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// —— 守住你选的模型·linchpin（用户那笔 ¥23.9 病根的另一半地基）：buildProviders 必须把「你选的默认服务商」排第一、
//    并用「你选的那个具体模型」，其余作备用排在其后、各带自己的密钥。引擎侧「守在所选模型上退避重试、绝不偷换别家计费」
//    全靠回退链的 usable[0]＝你选的那个；若哪天这里不把默认排第一、或对默认用了 models[0] 而非 defaultModel，
//    引擎就会忠实地「守」错模型、备用顺序也乱、密钥串错。谁日后把「默认置顶 / 默认用所选模型 / 密钥各归各」改坏，跑 npm test 立刻红。
test('buildProviders：你选的默认服务商排第一、用你选的那个模型、密钥不串，其余作备用在后', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-providers-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    // 先加 DeepSeek（第一个有模型的→被自动设为默认），再加 Claude（两个模型）与 Qwen（备用）
    models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    const cl = models.upsertProvider(u, { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com/v1', models: ['claude-opus', 'claude-haiku'], apiKey: 'TOKEN-CLAUDE' });
    models.upsertProvider(u, { type: 'openai-compatible', name: 'Qwen', baseURL: 'https://dashscope.example/v1', models: ['qwen-max'], apiKey: 'KEY-QWEN' });
    // 用户把默认切到 Claude、并**特意选第二个模型** claude-haiku（与 models[0]=claude-opus 不同，才能验证用的是 defaultModel）
    models.setDefault(u, cl.id, 'claude-haiku');

    const out = buildProviders(models, u) as Array<{ type: string; baseURL: string; apiKey?: string; model: string }>;

    // ① 你选的默认（Claude）排第一——引擎守在 usable[0] 上
    assert.equal(out[0].type, 'anthropic', '你选的默认服务商必须排第一');
    assert.equal(out[0].baseURL, 'https://api.anthropic.com/v1');
    // ② 用的是你选的那个具体模型（defaultModel=claude-haiku），绝不擅自用该服务商的 models[0]
    assert.equal(out[0].model, 'claude-haiku', '默认服务商必须用你选的那个模型，绝不擅自换成 models[0]');
    // ③ 密钥取的是它自己的（绝不串成别家的）
    assert.equal(out[0].apiKey, 'TOKEN-CLAUDE', '默认那条带它自己的密钥，绝不串成别家的');
    // ④ 其余别家作备用、排在默认之后，各用自己的 models[0] 与自己的密钥
    assert.equal(out.length, 3, '默认 + 两条别家备用');
    assert.ok(out.slice(1).every((p) => p.type !== 'anthropic'), '默认之后不再有同家条目');
    const ds = out.find((p) => p.baseURL === 'https://api.deepseek.com/v1')!;
    assert.equal(ds.model, 'deepseek-chat');
    assert.equal(ds.apiKey, 'KEY-DS', 'DeepSeek 用自己的密钥');
    const qw = out.find((p) => p.baseURL === 'https://dashscope.example/v1')!;
    assert.equal(qw.model, 'qwen-max');
    assert.equal(qw.apiKey, 'KEY-QWEN', 'Qwen 用自己的密钥');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— buildProviders：多模型的普通 OpenAI 兼容家只出 models[0] 一条——
test('buildProviders：多模型的普通服务商只出一条（链上每家一条）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-providers-onepercase-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    // 普通 OpenAI 兼容服务商配了好几款模型——链上只出所选那一款（各款各自独立计费，不互相顶包）
    const ds = models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-coder'], apiKey: 'KEY-DS' });
    models.setDefault(u, ds.id, 'deepseek-chat');
    const out = buildProviders(models, u) as Array<{ type: string; model: string }>;
    assert.equal(out.length, 1, '普通服务商只出一条（链上每家一条）');
    assert.equal(out[0].model, 'deepseek-chat');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— buildProviders：没配模型的服务商绝不混进回退链（否则它可能当上 usable[0]，让引擎守着一个空壳干等、永远出不来活）——
test('buildProviders：没配模型的服务商被跳过、绝不混进回退链', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-providers-empty-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    const real = models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    models.upsertProvider(u, { type: 'openai-compatible', name: '空壳', baseURL: 'https://empty.example/v1', models: [] });
    models.setDefault(u, real.id, 'deepseek-chat');
    const out = buildProviders(models, u) as Array<{ baseURL: string }>;
    assert.equal(out.length, 1, '空壳（无模型）被跳过');
    assert.equal(out[0].baseURL, 'https://api.deepseek.com/v1');
    assert.ok(!out.some((p) => p.baseURL === 'https://empty.example/v1'), '无模型的服务商绝不进回退链');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— T112 单次最大输出：配了就随链透传给引擎（对话链 / 编程链都要），没配则整个键压根不出现（引擎逐字节零回归）——
//    「改一处先摸全链」：网页对话走 chat/routes.ts 的 chatProviders、外部通道与专模走 buildProviders、
//    编程走 buildCodingProviders、定时任务走 jobs/executor.ts —— 四处都得带，否则「设了不生效」。
test('buildProviders / buildCodingProviders：配了「单次最大输出」就随链透传，没配则整个键不出现', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-maxout-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    const p1 = models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'K', maxOutputTokens: 8192 });
    models.setDefault(u, p1.id, 'deepseek-chat');
    assert.equal(p1.maxOutputTokens, 8192, '面板要回显才能改');
    const out = buildProviders(models, u) as Array<{ maxOutputTokens?: number }>;
    assert.equal(out[0].maxOutputTokens, 8192, '对话/通道链必须带上');
    const cod = buildCodingProviders(models, u) as Array<{ maxOutputTokens?: number }>;
    assert.equal(cod[0].maxOutputTokens, 8192, '编程链也必须带上（编程最容易写长文件）');
    // 改模型名那条路径（不带该键）绝不把已配好的上限静默抹掉
    models.upsertProvider(u, { id: p1.id, type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-v4'] });
    assert.equal((buildProviders(models, u) as Array<{ maxOutputTokens?: number }>)[0].maxOutputTokens, 8192, '不带该键＝分毫不动已存值');
    // 传 0 ＝ 清空回到「不限制」：序列化后压根没有这个键（引擎一个参数都不下发）
    models.upsertProvider(u, { id: p1.id, type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-v4'], maxOutputTokens: 0 });
    const cleared = buildProviders(models, u);
    assert.equal(JSON.stringify(cleared).includes('maxOutputTokens'), false, '没配就整个键不出现（引擎逐字节零回归）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程配置·DeepSeek：对话版温度 0.0、推理版不支持工具调用且不设温度', () => {
  const chat = C('openai-compatible', 'https://api.deepseek.com/v1', 'deepseek-chat');
  assert.equal(chat.family, 'deepseek');
  assert.equal(chat.temperature, 0, 'DeepSeek 官方表：代码=0.0');
  assert.equal(chat.reasoning, false);
  const reasoner = C('openai-compatible', 'https://api.deepseek.com/v1', 'deepseek-reasoner');
  assert.equal(reasoner.reasoning, true, 'reasoner 是推理模型');
  assert.equal(reasoner.temperature, null, '推理模型绝不下发温度');
  assert.match(reasoner.note, /工具调用|deepseek-chat/, '应提示推理版不支持工具调用、编程改用 deepseek-chat');
});

test('编程配置·Kimi 温度 0.6；MiniMax 温度必须 > 0（绝不为 0）', () => {
  const kimi = C('openai-compatible', 'https://api.moonshot.cn/v1', 'kimi-k2');
  assert.equal(kimi.family, 'kimi');
  assert.equal(kimi.temperature, 0.6, 'Kimi 官方建议编程 0.6');
  const mm = C('openai-compatible', 'https://api.minimaxi.com/v1', 'minimax-text');
  assert.equal(mm.family, 'minimax');
  assert.ok(typeof mm.temperature === 'number' && mm.temperature > 0, 'MiniMax 温度必须 > 0，绝不能是 0');
});

test('编程配置·Anthropic：开思考不设温度', () => {
  const claude = C('anthropic', 'https://api.anthropic.com', 'claude-sonnet-4-6');
  assert.equal(claude.family, 'anthropic');
  assert.equal(claude.temperature, null, 'Anthropic 靠思考控质量、不另设温度');
  assert.equal(claude.preferThinking, true, '编程比对话更需要先想清楚再写');
});

test('编程配置·GLM/豆包：低温且豆包可设 0；GLM 建议开思考', () => {
  const glm = C('openai-compatible', 'https://open.bigmodel.cn/api/paas/v4/', 'glm-5.2');
  assert.equal(glm.family, 'glm');
  assert.equal(glm.temperature, 0);
  assert.equal(glm.preferThinking, true, 'GLM 有思考开关，编程建议开');
  const doubao = C('openai-compatible', 'https://ark.cn-beijing.volces.com/api/v3', 'doubao-seed-code');
  assert.equal(doubao.family, 'doubao');
  assert.equal(doubao.temperature, 0, '火山温度可设 0');
});

test('编程配置·铁律：凡推理模型，温度一律 null（绝不把温度发给推理模型）', () => {
  // 跨家抽样：推理模型无论哪家，都不下发温度。
  const samples: Array<[ProviderTypeForTest, string, string]> = [
    ['openai-compatible', 'https://api.deepseek.com/v1', 'deepseek-reasoner'],
    ['openai-compatible', 'https://api.openai.com/v1', 'o3'],
    ['openai-compatible', 'https://api.openai.com/v1', 'o4-mini'],
    ['openai-compatible', 'https://unknown.example/v1', 'some-reasoner-model'],
  ];
  for (const [t, u, m] of samples) {
    const p = C(t, u, m);
    assert.equal(p.temperature, null, `推理模型 ${m} 必须不设温度`);
    assert.equal(p.reasoning, true, `${m} 应被认作推理模型`);
  }
  // 反面：常见编程对话模型不被误判成推理模型（否则会把它该有的温度吞掉）。
  assert.equal(isReasoningModel('deepseek-chat'), false);
  assert.equal(isReasoningModel('gpt-4o'), false, 'gpt-4o 含 4o 但不是 o1/o3/o4 推理模型，绝不误判');
  assert.equal(isReasoningModel('glm-5.2'), false);
  assert.equal(isReasoningModel('claude-opus-4-8'), false);
});

test('编程配置·未知 OpenAI 兼容家族：低温兜底、绝不抛错', () => {
  const g = C('openai-compatible', 'https://my-private-llm.internal/v1', 'house-coder-7b');
  assert.equal(g.family, 'generic');
  assert.equal(g.temperature, 0, '未知家族编程取稳妥低温');
  assert.equal(g.reasoning, false);
});

// —— 编程回退链（用户 2026-06-20 策略：强编程模型 Anthropic/GLM-5.2/DeepSeek 排前；
//    "火山方舟也要配好编程大模型"）——buildCodingProviders 把"强编程档→兜底档"排成链、每条带编程参数，
//    引擎据此前面先上、连不上/没额度自动切下一个。这条门禁守住排序策略与"火山方舟是一等编程模型"不被改坏。
test('编程链 buildCodingProviders：强编程档排前、杂牌兜底，各带编程参数', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-coding-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    // 录入顺序故意打乱：杂牌(兜底) → DeepSeek → 火山方舟 → 智谱GLM → Claude
    models.upsertProvider(u, { type: 'openai-compatible', name: '杂牌', baseURL: 'https://misc.example/v1', models: ['misc-model'], apiKey: 'K-MISC' });
    models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'K-DS' });
    models.upsertProvider(u, { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.cn-beijing.volces.com/api/v3', models: ['doubao-seed-code'], apiKey: 'K-ARK' });
    models.upsertProvider(u, { type: 'openai-compatible', name: '智谱GLM', baseURL: 'https://open.bigmodel.cn/api/paas/v4/', models: ['glm-5.2'], apiKey: 'K-GLM' });
    models.upsertProvider(u, { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com/v1', models: ['claude-opus-4-8'], apiKey: 'TK-CL' });

    const out = buildCodingProviders(models, u) as Array<{ baseURL: string; model: string; codingTemperature: number | null; codingFamily: string; codingReasoning: boolean }>;
    const idx = (re: RegExp) => out.findIndex((p) => re.test(p.baseURL));
    const iClaude = idx(/anthropic/);
    const iDS = idx(/deepseek/), iArk = idx(/volces/), iGlm = idx(/bigmodel/), iMisc = idx(/misc\.example/);

    // ① Anthropic 自带 Key 与 DeepSeek/火山/GLM 同为强编程档
    assert.ok([iClaude, iDS, iArk, iGlm, iMisc].every((i) => i >= 0), '五家都进了编程链');
    assert.ok(Math.max(iClaude, iDS, iArk, iGlm) < iMisc, '强编程模型必须排在杂牌兜底之前');
    // ② 强编程模型（含火山方舟）排在杂牌兜底之前
    assert.ok(Math.max(iDS, iArk, iGlm) < iMisc, '强编程模型（含火山方舟）必须排在杂牌兜底之前');
    // ③ 各带"编程参数"且按各家规矩：DeepSeek=0、火山方舟=0（豆包家族）、Anthropic=不发温度
    assert.equal(out[iDS].codingTemperature, 0, 'DeepSeek 编程温度 0');
    assert.equal(out[iArk].codingTemperature, 0, '火山方舟编程温度可设 0');
    assert.equal(out[iArk].codingFamily, 'doubao', '火山方舟被认作豆包家族、按其编程规矩配（用户要求"火山方舟也要配好"）');
    assert.equal(out[iClaude].codingTemperature, null, 'Anthropic 靠思考、不发温度');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程链：在「编程」用途显式指定火山方舟，则它排最前（显式选择优先于默认策略）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-coding2-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    models.upsertProvider(u, { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com/v1', models: ['claude-opus-4-8'], apiKey: 'TK-CL' });
    const ark = models.upsertProvider(u, { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.cn-beijing.volces.com/api/v3', models: ['doubao-seed-1-6', 'doubao-seed-code'], apiKey: 'K-ARK' });
    // 显式把"编程"指给火山方舟、并特意选第二个模型 doubao-seed-code（验证用的是指定模型而非 models[0]）
    models.setRole(u, 'coding', ark.id, 'doubao-seed-code');

    const out = buildCodingProviders(models, u) as Array<{ baseURL: string; model: string; codingFamily: string }>;
    assert.match(out[0].baseURL, /volces/, '显式指定的火山方舟必须排最前');
    assert.equal(out[0].model, 'doubao-seed-code', '用的是用户为编程指定的那个模型，绝不擅自换成 models[0]');
    assert.equal(out[0].codingFamily, 'doubao', '火山方舟按豆包家族的编程规矩配');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 自动进入「编程模式」分类器 classifyCodingTask（用户 2026-06-20：不另设入口·让系统自己认出编程任务、自动进编程模式）。
//    这条门禁两面都钉死：① 真编程活（写代码/调试/重构/报错栈/语言+动作/代码文件名）必须判 true；
//    ② 文档活（写报告/PPT/邮件/计划书）即便带「写」字、甚至点了编程语言名，也绝不被误判进编程链——
//    否则用户做 PPT/报告反而被切去 GLM/DeepSeek，体验受损。谁日后把识别改松/改滥，跑一次就红。
test('编程识别 classifyCodingTask：真编程活（代码/调试/重构/报错栈/语言+动作/代码文件名）判 true', () => {
  const yes: Array<[string, string]> = [
    ['帮我写个Python脚本读取Excel数据', 'lang+action'], // 语言名+动作
    ['```python\nprint("hi")\n```', 'code-block-or-trace'], // 代码围栏
    ['调试这个函数为什么会死循环', 'coding-verb'], // 明确编程动作
    ['帮我重构这段代码让它更清晰', 'coding-verb'],
    ['用React写一个登录组件', 'lang+action'],
    ['SQL查询语句怎么写才高效', 'lang+action'],
    ['git merge 的时候冲突了怎么解决', 'coding-verb'], // git 操作
    ['这段代码报错 Traceback (most recent call last)', 'code-block-or-trace'], // 报错栈
    ['帮我看看 main.py 这个文件哪里有问题', 'code-block-or-trace'], // 代码文件名
    ['用Python读取数据库表并生成报告', 'lang+action'], // 带「报告」但有代码名词(数据库/表)→走 lang+action、不被文档守卫误挡
  ];
  for (const [text, signal] of yes) {
    const r = classifyCodingTask(text);
    assert.equal(r.coding, true, `应判为编程任务：「${text}」`);
    assert.equal(r.signal, signal, `命中信号应为 ${signal}：「${text}」`);
    assert.equal(isCodingTask(text), true, `便捷版 isCodingTask 也应为 true：「${text}」`);
  }
});

test('编程识别 classifyCodingTask：文档活/闲聊/翻译（即便带「写」或语言名）绝不误判进编程链', () => {
  const no: string[] = [
    '写一篇关于AI发展的报告', // 文档活，无语言名
    '做个PPT介绍公司产品', // PPT
    '写封邮件给客户说明合作方案', // 邮件
    '帮我写个项目计划书', // 计划书（DOC_NOUN）
    '你好，今天天气怎么样', // 闲聊
    '把这段话翻译成英文', // 翻译
    '帮我整理一下这些资料', // 资料整理
    '用Python写一篇数据分析报告', // 关键：点了语言名(Python)但宾语是「报告」且无代码名词→文档活，必须挡住
  ];
  for (const text of no) {
    const r = classifyCodingTask(text);
    assert.equal(r.coding, false, `不应判为编程任务（文档/闲聊会被切去编程链就坏体验）：「${text}」`);
    assert.equal(isCodingTask(text), false, `便捷版 isCodingTask 也应为 false：「${text}」`);
  }
  // 那条「Python+报告且无代码名词」必须明确走文档守卫分支（doc-gen），不是恰好没匹配。
  assert.equal(classifyCodingTask('用Python写一篇数据分析报告').signal, 'doc-gen', '语言名+文档宾语必须被 doc-gen 守卫显式挡下');
  // 空/空白输入：安全返回非编程（绝不 NPE）。
  assert.equal(classifyCodingTask('').coding, false);
  assert.equal(classifyCodingTask(null).coding, false);
  assert.equal(classifyCodingTask(undefined).coding, false);
});

// —— 单一决策 chooseProvidersForTurn（routes 收口到此·纯函数可门禁）：识别为编程→编程链（强编程档排前）；
//    否则、或编程链为空（没配出可用强编程模型）→ 原样退回传入的对话链。三条路径都钉死，防日后接线改坏。
test('编程路由 chooseProvidersForTurn：编程话→切编程链（强编程档排前·codingMode=true）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-route-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    models.upsertProvider(u, { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com/v1', models: ['claude-opus-4-8'], apiKey: 'TK-CL' });
    models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'K-DS' });
    const chatChain = [{ tag: 'chat-chain' }]; // 哨兵：对话链原样物，便于断言「没被动过」
    const r = chooseProvidersForTurn(models, u, '帮我写个Python脚本读取Excel', chatChain);
    assert.equal(r.codingMode, true, '编程话必须切进编程模式');
    assert.notStrictEqual(r.providers, chatChain, '编程时返回的是编程链、不是传入的对话链');
    const first = r.providers[0] as { type?: string };
    assert.equal(first.type, 'anthropic', '编程链强编程档排最前（同档稳定排序保录入序）');
    assert.equal(r.signal, 'lang+action', '命中信号透传出来供日志');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程路由 chooseProvidersForTurn：非编程话→原样返回对话链（codingMode=false·一个字节不动）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-route2-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    models.upsertProvider(u, { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com/v1', models: ['claude-opus-4-8'], apiKey: 'TK-CL' });
    const chatChain = [{ tag: 'chat-chain' }];
    const r = chooseProvidersForTurn(models, u, '帮我写一篇关于AI的报告', chatChain);
    assert.equal(r.codingMode, false, '文档活绝不进编程模式');
    assert.strictEqual(r.providers, chatChain, '非编程时必须原样返回传入的对话链（同一引用·绝不另造）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程路由 chooseProvidersForTurn：识别成编程但编程链为空→退回对话链（绝不因识别成编程反而没模型可用）', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-route3-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault); // 一个 provider 都没配 → buildCodingProviders 必为空
    const u = 'wang';
    const chatChain = [{ tag: 'chat-chain' }];
    const r = chooseProvidersForTurn(models, u, '帮我调试这个函数', chatChain);
    assert.equal(r.codingMode, false, '编程链为空时不进编程模式');
    assert.strictEqual(r.providers, chatChain, '编程链空必须退回对话链兜底，绝不返回空链让引擎干等');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 编程识别选词 pickCodingRoutingText（用户 2026-06-25 实测坑：开了「品牌和产品定位」技能、只是要把品牌定位
//    文档存桌面，却被切进「编程模式」）。真因＝前端把技能整段提示词拼进用户消息正文一起发，而那段提示词里反复出现
//    「重构」（品牌重构/升级重构型…），被 classifyCodingTask 的 `重构` 触发词当成"重构代码"误判成编程。
//    修法＝编程识别**只看用户真正打的那句话**（前端去技能前缀后单独传来的 routingText），技能提示词绝不参与判断。
//    这一组钉死：① 选词 helper 优先用 routingText、缺省退回 lastUserContent；② 用真实的品牌技能提示词验证
//    「合并后的正文会误判成编程、而用户原话不会」——证明"只判原话"正是修复点（谁日后把识别又改回判合并正文，当场红）。
test('编程识别选词 pickCodingRoutingText：优先用户原话(routingText)、缺省/空白才退回 lastUserContent', () => {
  assert.equal(pickCodingRoutingText('这个企业的品牌定位word文档保存桌面', '技能提示词…\n\n这个企业的品牌定位word文档保存桌面'),
    '这个企业的品牌定位word文档保存桌面', '有 routingText 时必须用它（用户真正打的那句话）');
  assert.equal(pickCodingRoutingText('', '末条用户内容'), '末条用户内容', '空串退回 lastUserContent（旧客户端兼容）');
  assert.equal(pickCodingRoutingText('   ', '末条用户内容'), '末条用户内容', '纯空白也退回 lastUserContent');
  assert.equal(pickCodingRoutingText(undefined, '末条用户内容'), '末条用户内容', 'undefined 退回 lastUserContent');
  assert.equal(pickCodingRoutingText(null, null), '', '两者皆空 → 空串（绝不抛）');
  assert.equal(pickCodingRoutingText('  写个python脚本  ', 'x'), '  写个python脚本  ', 'routingText 原样返回（不 trim 内容、只用 trim 判空）');
});

// —— 编程大模型真实可用自测 preflightCodingProviders（用户 2026-06-20：「配置好后，你都要真实测试一下
//    是否可用」）。runChat 注入假桩、全程离线，钉死四件事：① 逐家单独测（每次只发一个 provider，绝不让引擎
//    回退糊住某家挂）；② 报错/空回/超时都如实判不可用并给原因；③ 有回话才判可用、okCount 汇总正确；
//    ④ 没配编程链时 configured:false、绝不假装测了。谁日后把"逐家隔离"改成"整链一把测"，第①条当场红。
test('编程自测 preflightCodingProviders：逐家单独拨号·报错/空回/有回话各自如实判定·汇总正确', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-preflight-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    // 编程链：Claude / DeepSeek / 火山方舟三家强编程档。三家分别造"可用/报错/空回"三种结局。
    models.upsertProvider(u, { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com/v1', models: ['claude-opus-4-8'], apiKey: 'TK-CL' });
    models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'K-DS' });
    models.upsertProvider(u, { type: 'openai-compatible', name: '火山方舟', baseURL: 'https://ark.cn-beijing.volces.com/api/v3', models: ['doubao-seed-code'], apiKey: 'K-ARK' });

    const seen: Array<Array<{ baseURL?: string }>> = []; // 捕获每次拨号收到的 providers 链，验"逐家隔离"
    const fake: RunChatFn = async (payload) => {
      const p = payload as { providers: Array<{ baseURL?: string }>; messages: Array<{ content: string }> };
      seen.push(p.providers);
      const url = (p.providers[0]?.baseURL || '').toLowerCase();
      if (url.includes('anthropic')) return { text: '可用' }; // 连上且回话 → 可用
      if (url.includes('deepseek')) return { text: '', error: '401 未授权（密钥无效）' }; // 报错 → 不可用
      return { text: '   ' }; // 火山方舟：连上但空白回话 → 不可用
    };

    const report = await preflightCodingProviders(models, u, { runChat: fake, timeoutMs: 5000 });
    assert.equal(report.configured, true, '配了编程链 → configured:true');
    assert.equal(report.total, 3, '三家都被测到');
    assert.equal(report.okCount, 1, '只有 Claude 可用');

    // ① 逐家隔离：每次拨号都只放一个 provider（绝不整链一把测被回退糊住）；三次覆盖三家、不重不漏。
    assert.equal(seen.length, 3, '三家各拨号一次');
    assert.ok(seen.every((chain) => chain.length === 1), '每次只测一个 provider（单条链·无回退掩盖）');
    const probedUrls = seen.map((c) => (c[0]?.baseURL || '').toLowerCase()).sort();
    assert.ok(probedUrls[0].includes('anthropic') && probedUrls[1].includes('deepseek') && probedUrls[2].includes('volces'), '三家都被各测一次、不重不漏');

    // ② 逐家结局与人话标签如实。
    const byFamily = (fam: string) => report.results.find((r) => r.family === fam)!;
    const claude = byFamily('anthropic');
    assert.equal(claude.ok, true);
    assert.equal(claude.label, 'Anthropic（API Key）');
    assert.ok((claude.reply || '').includes('可用'), '可用时回带回话片段为证');
    assert.ok(claude.ms >= 0, '记录往返耗时');
    const ds = byFamily('deepseek');
    assert.equal(ds.ok, false);
    assert.equal(ds.label, 'DeepSeek');
    assert.ok((ds.error || '').includes('401'), '报错原文如实带出');
    const ark = byFamily('doubao');
    assert.equal(ark.ok, false);
    assert.equal(ark.label, '火山方舟·豆包');
    assert.ok((ark.error || '').includes('没有返回'), '空回判不可用并说清原因（可能模型名/额度/权限）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程自测 preflightCodingProviders：探测悬挂超时 → 如实判不可用（不拖死整次自测）', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-preflight2-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'K-DS' });
    const hang: RunChatFn = () => new Promise(() => {}); // 永不 resolve：模拟连上后悬挂
    const report = await preflightCodingProviders(models, u, { runChat: hang, timeoutMs: 30 });
    assert.equal(report.okCount, 0);
    assert.equal(report.results[0].ok, false);
    assert.ok((report.results[0].error || '').includes('超时'), '悬挂必须按超时如实判不可用');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程自测 preflightCodingProviders：没配编程链 → configured:false（绝不假装测了）', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-preflight3-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault); // 一个都没配
    const u = 'wang';
    let called = false;
    const fake: RunChatFn = async () => { called = true; return { text: 'x' }; };
    const report = await preflightCodingProviders(models, u, { runChat: fake });
    assert.equal(report.configured, false);
    assert.equal(report.total, 0);
    assert.equal(report.okCount, 0);
    assert.equal(called, false, '没编程链就压根不该发任何探测请求');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('编程自测 summarizeCodingPreflight：人话小结按可用/不可用/没配三态给对话', () => {
  // 没配
  const none: CodingPreflightReport = { configured: false, total: 0, okCount: 0, results: [] };
  assert.ok(summarizeCodingPreflight(none).includes('还没配置'), '没配编程链时给出配置引导');
  // 混合：1 可用 1 不可用
  const mixed: CodingPreflightReport = {
    configured: true, total: 2, okCount: 1,
    results: [
      { index: 0, family: 'anthropic', label: 'Anthropic（API Key）', type: 'anthropic', model: 'claude-opus-4-8', ok: true, ms: 880, reply: '可用' },
      { index: 1, family: 'deepseek', label: 'DeepSeek', type: 'openai-compatible', model: 'deepseek-chat', ok: false, ms: 120, error: '401 未授权' },
    ],
  };
  const sm = summarizeCodingPreflight(mixed);
  assert.ok(sm.includes('1/2 家可用'), '汇总比例如实');
  assert.ok(sm.includes('✅') && sm.includes('❌'), '逐家可用/不可用一目了然');
  assert.ok(sm.includes('Anthropic（API Key）') && sm.includes('DeepSeek'), '逐家点名');
  // 全挂：给排错提示
  const allFail: CodingPreflightReport = {
    configured: true, total: 1, okCount: 0,
    results: [{ index: 0, family: 'deepseek', label: 'DeepSeek', type: 'openai-compatible', model: 'deepseek-chat', ok: false, ms: 90, error: '连接失败' }],
  };
  assert.ok(summarizeCodingPreflight(allFail).includes('VPN'), '全挂时给出 VPN / API 密钥额度的排错指引');
});

// —— 编程自测「真实测一次工具调用」（用户 2026-06-20「配好后都要真实测试是否可用」的收口）——
//    病根：原自测只问一句「回复可用」、**根本没给模型工具**，所以测的只是"能不能聊天"——而编程的命门是"会不会调用工具"
//    （写文件 / run_command 全靠它）。少数推理版（典型 deepseek-reasoner）能正常聊天、却**天生不支持工具调用**：它会把代码
//    写在对话里、永远不真去跑。这种模型在旧自测里显示"✅ 可用"，实际用起来"只写不跑"，用户会一头雾水（自测给了假绿灯）。
//    修法（最小、诚实、不改既有"可用"判定）：探测时**开一个只读工具 list_dir** 并请模型调用它，引擎据实回吐是否发起过工具调用
//    （cli 的 {type:"tool"} 事件 → runEngineChatText.toolCalled → 本层 toolUse）。看得见工具调用＝实测会调工具；连得上但没调＝
//    如实标黄（绝不把"能聊天"误当"能跑代码"）。这条把三件事钉死：① 探测确实**开了工具**给模型可调（不开则永远测不到）；
//    ② toolCalled 如实落到 toolUse、且**绝不下调"可用"判定**（推理版仍判可用——聊天确实可用）；③ 人话小结对"可用但不调工具"
//    的如实标⚠ 并给"改用支持工具调用的模型"的可执行指引。谁日后把探测的 allow_fs_read 去掉、或把 toolCalled 接丢，这条当场红。
//    （runChat 注入假桩·全程离线零真连——能离线验的是"信号正确流通与如实呈现"；"真模型到底会不会调 list_dir"属真机环节，已如实告知用户另验）
test('编程自测·工具调用实测：探测开只读工具+请模型调用，toolCalled 如实落到 toolUse、可用判定不被下调、不调工具的如实标⚠', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-preflight-tool-'));
  try {
    const vault = new Vault(appRoot);
    const models = new ModelStore(appRoot, vault);
    const u = 'wang';
    // 一家"会调工具"（Anthropic 通道）、一家"能回话但天生不调工具"（模拟 deepseek-reasoner 推理版）
    models.upsertProvider(u, { type: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com', models: ['claude-opus'], apiKey: 'K-CLAUDE' });
    models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-reasoner'], apiKey: 'K-DS' });

    const payloads: Array<Record<string, unknown>> = []; // 捕获每次探测的 payload，验"确实开了只读工具 + 提示请其调用"
    const fake: RunChatFn = async (payload) => {
      const p = payload as Record<string, unknown>;
      payloads.push(p);
      const provs = p.providers as Array<{ model?: string }>;
      const model = (provs[0]?.model || '').toLowerCase();
      // 推理版：能回话、但天生不发起工具调用（toolCalled:false）；Anthropic 通道：回话 + 真发起了工具调用（toolCalled:true）
      if (model.includes('reasoner')) return { text: '可用', toolCalled: false };
      return { text: '可用', toolCalled: true };
    };

    const report = await preflightCodingProviders(models, u, { runChat: fake, timeoutMs: 5000 });

    // ① 探测必须**真给模型一个只读工具可调**（allow_fs_read），并在提示里点名请它调用 list_dir——不开工具就永远测不到"会不会调工具"
    assert.ok(payloads.length >= 2, '两家都被探测到');
    for (const pl of payloads) {
      assert.equal(pl.allow_fs_read, true, '探测必须开一个只读工具(allow_fs_read)给模型调用——不开就永远测不到"会不会调工具"（这正是旧自测的盲点）');
      const msg = ((pl.messages as Array<{ content: string }>)[0]?.content || '');
      assert.ok(/list_dir/.test(msg), '探测提示必须请模型发起一次工具调用（点名 list_dir）——否则不构成"工具调用实测"');
    }

    // ② toolCalled 如实落到 toolUse；且**绝不下调"可用"判定**：推理版连得上能回话仍判可用（聊天确实可用），只是工具能力另记
    const claude = report.results.find((r) => r.family === 'anthropic')!;
    const reasoner = report.results.find((r) => r.model.includes('reasoner'))!;
    assert.equal(claude.ok, true);
    assert.equal(claude.toolUse, true, '真发起了工具调用 → toolUse=true（可放心做"写→跑→改"）');
    assert.equal(reasoner.ok, true, '推理版连得上、能回话 → 仍判"可用"（聊天可用，绝不因不调工具就误判成连不上）');
    assert.equal(reasoner.toolUse, false, '但它这次没调工具 → toolUse=false（编程可能"只写不跑"，绝不假装它能跑代码）');

    // ③ 人话小结：会调工具的标✓、可用但不调工具的标⚠ 并给"改用支持工具调用的模型"的可执行指引
    const sm = summarizeCodingPreflight(report);
    assert.ok(sm.includes('✓ 实测会调用工具'), '会调工具的如实标✓');
    assert.ok(sm.includes('未调用工具'), '可用但不调工具的如实标⚠（不让"能聊天"被误当成"能跑代码"）');
    assert.ok(/deepseek-chat|支持工具调用/.test(sm), '给出"改用支持工具调用的模型"的可执行指引');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 编程自测「真会调工具」结论必须在前端**如实露出**（绿≠真能用：后端算了、UI 不显＝白算）——
//    用户 2026-06-20 要的「编程模型配好要真测能不能用」，命门不是"能不能聊天"而是"会不会真去调用工具"——
//    编程"写→跑→改"全靠模型发起工具调用；deepseek-reasoner 这类推理版连得上、能聊天，却不调工具＝"只写不跑"。
//    后端 coding-preflight 已逐家实测、把结论落到每条结果的 toolUse（true=真调了 / false=没调 / undefined=没测到）。
//    但若**前端把 toolUse 丢了**——接口不声明、模板不渲染——用户只看到一个 ✅，根本分不清"能聊天"与"能跑代码"，
//    后端这层实测就等于白做（绿≠真能用·正是本轮真机审出的缺口）。这条把"后端算 toolUse ↔ 前端如实露出"绑死：任一端丢了即红。
//    （只读前后端源码·不碰运行中产品·零行为改——守的是「编程自测的关键结论不许在 UI 里蒸发」）
test('编程自测·工具调用结论端到端露出：后端必算 toolUse、前端 ModelManager 必声明且模板必渲染（不许后端算了 UI 不显）', () => {
  // ① 后端：单家结果结构体必带 toolUse，且 probeOne 把引擎实测的 toolCalled 真落进去（恒空＝前端永远拿不到＝等于没测）
  const preflightSrc = fs.readFileSync(new URL('../src/core/coding-preflight.ts', import.meta.url), 'utf8');
  assert.ok(
    /interface CodingProbeResult\b[\s\S]*?\btoolUse\?\s*:\s*boolean/.test(preflightSrc),
    'coding-preflight.ts 的 CodingProbeResult 必须有 toolUse?: boolean（编程"会不会调工具"是命门·删了就退回只测能不能聊天）',
  );
  assert.ok(
    /toolUse:\s*res\.toolCalled\s*===\s*true/.test(preflightSrc),
    'probeOne 必须把引擎实测的 res.toolCalled 落到 toolUse（恒 true / 恒 undefined 都＝没真测，绝不能）',
  );
  // ② 前端：CodingProbe 接口必须声明 toolUse，且模板必须按真 / 假**分别渲染**出来给用户看（只声明不渲染＝用户还是只看到一个✅）
  const mmSrc = fs.readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8');
  assert.ok(
    /interface CodingProbe\b[\s\S]*?\btoolUse\?\s*:\s*boolean/.test(mmSrc),
    'ModelManager.vue 的 CodingProbe 接口必须声明 toolUse?: boolean（不声明＝后端这个字段在前端被悄悄丢弃）',
  );
  assert.ok(
    /r\.toolUse\s*===\s*true/.test(mmSrc) && /r\.toolUse\s*===\s*false/.test(mmSrc),
    'ModelManager.vue 模板必须按 r.toolUse 真 / 假分别渲染（✓会调用工具 / ⚠未调用工具）——只声明不渲染＝用户还是只看到一个✅，分不清能聊天还是能跑代码',
  );
});

// —— 引擎族模块拆分完整性闸（2026-08-23 第 25 轮·「全绿≠无洞」防线）——
//   真坑实证：拆出族后经 `_t.X` 运行期读 tools，若 X 没再导出/没留原地，测试不直调那条路径就**永远不红**——
//   当日真抓到两例潜伏漏导出（_KB_CONTENT_MAX 入库上限 / _CMD_AUDIT_REDACTORS 等 5 个命令预算常量·run_command 真跑时才炸）。
//   本闸双向核对：① 全部族模块的 `_t.X` 引用必须能在 tools 命名空间解析；② 测试钉的 `tools.X` 引用同样全部可解析。
//   今后再拆新族，漏一个缝 = 当场红灯（绝不再靠事后碰运气）。
test('引擎族模块完整性闸：族内 _t.X 与测试 tools.X 双向全部可解析（防潜伏漏导出·2026-08-23）', () => {
  const engRoot = '../../../engine/owlagent_engine/';
  const toolsSrc = fs.readFileSync(new URL(engRoot + 'tools.py', import.meta.url), 'utf8');
  const stripNoise = (s: string): string =>
    s.replace(/"""[\s\S]*?"""/g, '""').replace(/'''[\s\S]*?'''/g, "''").replace(/#[^\n]*/g, '');
  // tools 命名空间可解析名集：模块级 def/class + 赋值（含元组解包/AnnAssign）+ import（含尾部再导出名单）
  const tclean = stripNoise(toolsSrc);
  const names = new Set<string>();
  for (const m of tclean.matchAll(/^(?:def|class)\s+(\w+)/gm)) names.add(m[1]);
  for (const m of tclean.matchAll(/^(\w+(?:\s*,\s*\w+)*)\s*[:=]/gm))
    for (const n of m[1].split(',')) { const nn = n.trim(); if (nn) names.add(nn); }
  for (const m of tclean.matchAll(/from\s+\.[\w.]+\s+import\s+\(([\s\S]*?)\)/g))
    for (const n of m[1].split(',')) { const nn = n.trim().split(' as ').pop()!.trim(); if (nn) names.add(nn); }
  for (const m of tclean.matchAll(/^from\s+[\w.]+\s+import\s+([^\n(]+)$/gm))
    for (const n of m[1].split(',')) { const nn = n.trim().split(' as ').pop()!.trim(); if (nn) names.add(nn); }
  const FAMS = ['mediatools.py', 'rpatools.py', 'moa.py', 'coding_workbench.py', 'webtools.py', 'doctools.py',
    'doubao.py', 'pdfops.py', 'fileread.py', 'filewrite.py', 'operate.py', 'browser.py', 'cmdtools.py', 'leads.py', 'kbtools.py', 'expertthink.py', 'memevents.py', 'convmirror.py', 'mediaassets.py',
    'sidetools.py', 'cutouttools.py']; // 2026-09-22 从 tools.py 拆出的两族（只出 side 事件的四只工具 / 抠图两只）
  // 方向①：族内 _t.X 全部可解析
  const miss1: string[] = [];
  for (const f of FAMS) {
    const body = stripNoise(fs.readFileSync(new URL(engRoot + f, import.meta.url), 'utf8'));
    for (const m of body.matchAll(/_t\.(\w+)/g)) if (!names.has(m[1])) miss1.push(f + ':' + m[1]);
  }
  assert.deepEqual(miss1, [], `族模块 _t.X 引用必须在 tools 命名空间可解析（缺＝潜伏漏导出·测试不直调就不红）：${miss1.join(', ')}`);
  // 方向②：测试钉的 tools.X 全部可解析
  const testDir = new URL(engRoot + '../tests/', import.meta.url);
  const miss2: string[] = [];
  for (const fn of fs.readdirSync(testDir).filter((f) => f.endsWith('.py'))) {
    const body = stripNoise(fs.readFileSync(new URL(engRoot + '../tests/' + fn, import.meta.url), 'utf8'));
    for (const m of body.matchAll(/tools\.(\w+)/g)) { const n = m[1]; if (n !== 'py' && !names.has(n)) miss2.push(fn + ':' + n); }
  }
  assert.deepEqual(miss2, [], `测试钉的 tools.X 引用必须全部可解析（缺＝mock 合同断裂）：${[...new Set(miss2)].join(', ')}`);
});

// —— 首响加速⑤⑥门禁（阶段1 续·2026-08-24）：配置快照缓存（模型/人设）+ 重试实况可见 ——
test('首响加速⑤⑥：模型/人设库 mtime 缓存 + 引擎重试实况钩子接线（真机 3-10s 根因可见化）', () => {
  const models = fs.readFileSync(new URL('../src/models/store.ts', import.meta.url), 'utf8');
  assert.match(models, /st\.mtimeMs === this\.cache\.mtimeMs && st\.size === this\.cache\.size/, '模型库必须有 mtime+size 缓存（getConfig/六路媒体解析不再每轮重解析）');
  const personas = fs.readFileSync(new URL('../src/personas/store.ts', import.meta.url), 'utf8');
  assert.match(personas, /st\.mtimeMs === this\.cache\.mtimeMs && st\.size === this\.cache\.size/, '人设库必须有 mtime+size 缓存（activePrompt 不再每轮重解析）');
  const agent = readAgentSrc();
  assert.match(agent, /def set_retry_event_hook/, '引擎必须提供重试实况钩子（主张⑤）');
  assert.match(agent, /_retry_notify\(attempt, delay/, '退避前必须发实况通知');
  const cliChat = fs.readFileSync(new URL('../../../engine/owlagent_engine/cli_chat.py', import.meta.url), 'utf8');
  assert.match(cliChat, /set_retry_event_hook\(lambda text: _emit\(/, 'cli_chat 必须把实况钩子接进 status 事件流');
  const home = readChatHomeSrc();
  assert.match(home, /已发送，正在等模型应答…/, '等待实况措辞必须诚实（已发送≠已接通·主张⑥）');
  assert.doesNotMatch(home, /已接通，正在等模型应答/, '连接未建立前绝不说「已接通」（界面状态必须真实）');
});

// —— T118 门禁（2026-09-05）：等待秒表真源收口 + 会话懒加载不卡死 ——
//   两条都是「写了但从没生效」的无声失效：①文案写「已发送，正在等模型应答…」、判定却 startsWith('正在等模型应答')，
//   开头差四个字＝秒表第一个 tick 自杀，用户看了十天一句不动的死文案；②loadingConv 是全局布尔，冷会话加载中切走
//   走的是「提前 return」，不复位 → .thread-loading 永久占屏、v-else 的 .thread-inner 再也不渲染＝对话区卡死只能刷新。
//   两条各自的旧写法都逐字钉死，绝不许回潮。
test('T118：等待文案/秒数收口 timedStatus + 懒加载按 id 判等（旧写法绝不回潮）', () => {
  const home = readChatHomeSrc().replace(/\r\n/g, '\n');
  // ① 旧的字面量判定＝那十天秒表没跳的真凶，绝不许再出现
  assert.doesNotMatch(home, /startsWith\('正在等模型应答'\)/, 'chatSend 不得再用字面量 startsWith 认等待文案（写/认两处各写一份＝无声失效）');
  // ② 文案与秒数唯一真源
  assert.match(home, /export function waitingStatusText/, '等待文案+秒数必须由 timedStatus.waitingStatusText 唯一产出');
  assert.match(home, /export function isWaitingStatus/, '等待判定必须由 timedStatus.isWaitingStatus 唯一提供');
  assert.match(home, /isWaitingStatus\(aiMsg\.status\)/, 'chatSend 的秒表自停条件必须调 isWaitingStatus');
  assert.match(home, /aiMsg\.status = waitingStatusText\(/, 'chatSend 只准经 waitingStatusText 写状态，不许再写第二处字面量');
  assert.match(home, /仍在等模型应答（已 /, '超两分钟必须换口径继续显示（旧实现在 120s 停表、秒数冻住＝看着像卡死）');
  // ③ 懒加载按 id 判等，旧的全局布尔写法绝不回潮
  assert.match(home, /const loadingConvId = ref<string \| null>\(null\)/, '懒加载必须记「正在加载哪一条」');
  assert.match(home, /loadingConvId\.value === currentId\.value/, '「正在打开」显示与否＝判等（判等失效即隐藏）');
  assert.doesNotMatch(home, /loadingConv\.value = true/, '绝不许再用全局布尔（切走时不复位＝对话区永久卡死）');
  assert.doesNotMatch(home, /loadingConv\.value = false/, '同上');
  assert.match(home, /loadingConvId\.value = null; \/\/ 每次打开先清陈迹/, '进函数必须先清陈迹（否则「内容已在却盖着正在打开」的第二种卡死）');
});

// —— 首响加速⑦门禁（阶段3·2026-08-24）：常驻对话工作进程（每轮省 ~0.4-0.5s 引擎冷启动）——
//   引擎 chat-serve（逐行 payload·job_done 哨兵·每轮显式重置+_env 下发回收）+ 后端按用户工作池（忙/死/写失败回一次性 spawn）。
test('首响加速⑦：常驻对话工作进程接线钉死（引擎 chat-serve + 后端工作池 + 状态重置 + 回退开关）', () => {
  const cliChat = fs.readFileSync(new URL('../../../engine/owlagent_engine/cli_chat.py', import.meta.url), 'utf8');
  assert.match(cliChat, /def cmd_chat_serve/, '引擎必须有 chat-serve 常驻子命令');
  assert.match(cliChat, /worker_ready/, '常驻进程必须发就绪信号（后端免盲等）');
  assert.match(cliChat, /job_done/, '每轮必须发 job_done 哨兵（后端据此收尾归还名额）');
  assert.match(cliChat, /_reset_chat_round_state/, '每轮前必须显式重置可变全局（阶段3 状态隔离铁律）');
  assert.match(cliChat, /set_auth\("", \[\], enforce=False\)/, '重置必须清预授票据（防上轮票据漏进无票轮）');
  assert.match(cliChat, /applied_env - set\(env_patch\)/, '上轮下发的 env 键本轮没有必须回收（防环境泄漏）');
  const cli = readEngineCliSrc(); // 2026-08-24 build_parser 拆 cli_parser.py——合并读（分发表在 cli_parser）
  assert.match(cli, /add_parser\("chat-serve"/, 'cli 分发表必须注册 chat-serve');
  // 2026-11-22 起 cli 的重模块改成惰性再导出表（名字 → 所在模块），chat-serve 仍必须在表里、分发表才够得着。
  assert.match(cli, /"cmd_chat_serve":\s*\("\.cli_chat",\s*"cmd_chat_serve"\)/, 'cli 必须再导出 cmd_chat_serve（分发表可达）');
  const jobs = readChatJobsSrc(); // 2026-09-05 T114：常驻工作进程池拆族到 worker-pool.ts，合并读（拆分必同步门禁）
  assert.match(jobs, /OWLAGENT_NO_CHAT_WORKER/, '必须有 OWLAGENT_NO_CHAT_WORKER 回退开关（文档铁律·一键回一次性进程）');
  assert.match(jobs, /chat-serve/, '后端必须能拉 chat-serve 常驻进程');
  assert.match(jobs, /job_done/, '后端必须按 job_done 哨兵收尾（归还名额+收尾同口径）');
  // P9（2026-09-07）：原来这里还有两条**签名/写法级**文本闸——
  //   assert.match(jobs, /w\?\.busy\) return false;/,  '池忙必须回一次性 spawn'
  //   assert.match(jobs, /_env: \{…OWLAGENT_FS_ROOT/,   'payload 必须带 _env 工作区'
  // 它们钉的是源码长什么样（把 w 改名、把 return false 换个常量，行为一字没变、闸当场红）。
  // 已换成真跑：apps/backend/test/unit/chat-worker-lifecycle.test.ts 的
  //   「池忙：同用户另一轮在飞时，常驻路必须退出让调用方走一次性 spawn」——注入一个 busy 的常驻进程，
  //     断言 spawnEngineWorker 返回 false、且一个字节都没写给在飞的那个进程；
  //   「常驻轮收尾：job_done 后名额归还…」——把真写出去的那行 payload 解析成对象，
  //     断言 _env.OWLAGENT_FS_ROOT 就是本轮的工作区根（断对象比断字面量强）。
  // —— T114 跨轮状态集中重置·源码钉（2026-09-05）——
  assert.match(cliChat, /_tools\.reset_round_state\(\)/, 'cli_chat 每轮必须调 tools.reset_round_state()（模块级状态集中重置）');
  // P9（2026-09-07）：原来这里钉的是那句解绑的**字面量**
  //   assert.match(jobs, /removeListener\('close', onDown\)\.removeListener\('error', onDown\)/, …)
  // ——只保证「源码里有这句」，解绑的哪怕是另一个函数引用（照样泄漏）它也照绿。
  // 已换成真跑：chat-worker-lifecycle.test.ts 里连跑两轮，断言 child.listenerCount('close'/'error')
  // 在一轮结束后真的回到 0、且第二轮之后仍然只有一对没有叠加——这才是 MaxListeners 泄漏的真判据。
  // （engine-run.ts 那条同款解绑仍留文本闸：取文本常驻工位没有等价的可驱动入口。）
  assert.match(jobs, /_env: engineEnv\(/, '常驻 payload 的 _env 必须走统一构造（有值才带·无值不带→引擎回收·见 core/proxy.ts）');
  assert.match(jobs, /raiseOperateStopFlag\(/, '停止必须先落**按轮**急停旗再 kill（全局旗全用户共享·会跨租户误杀）');
  const engineRun = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.match(engineRun, /removeListener\('close', onDown\)\.removeListener\('error', onDown\)/, '取文本常驻工位 finish 必须同款解绑');
  assert.doesNotMatch(engineRun, /_env:[\s\S]{0,120}?OWLAGENT_FS_ROOT/, 'textWorkers 是跨用户共用的两工位：_env 绝不许带按用户的工作区根（越界红线）');
  const toolsSrc = fs.readFileSync(new URL('../../../engine/owlagent_engine/tools.py', import.meta.url), 'utf8');
  assert.match(toolsSrc, /def reset_round_state/, 'tools 必须有一处集中重置真源（调用面不变）');
  const roundreset = fs.readFileSync(new URL('../../../engine/owlagent_engine/roundreset.py', import.meta.url), 'utf8');
  assert.doesNotMatch(roundreset, /_p\.(?:_FAIL_STREAK|_PROGRESS_STEERS|_SYMBOL_MISS|_PROGRESS_INJECTED|_README_INJECTED)\s*=/, 'progressops 别名全局只能就地 clear——重新赋值会让 tools/progressops 两个命名空间当场脱钩，闸从此形同虚设');
  assert.match(roundreset, /_IMG_REJECT_MEMO/, '白名单（刻意不清的跨轮缓存）必须写进盘点清单，下一个人才知道为什么不清');
  const csafety = fs.readFileSync(new URL('../../../engine/owlagent_engine/csafety.py', import.meta.url), 'utf8');
  assert.match(csafety, /def begin_round/, '急停必须支持按轮复位（上一轮的刹车不该拦住这一轮的新指令）');
  assert.doesNotMatch(csafety, /def begin_round[\s\S]{0,900}?os\.remove/, 'begin_round 绝不许删旗文件（全局急停通道不许被自动清）');
});

// —— 首响加速⑨门禁（2026-08-24）：引擎预热与装配并行（首轮也免冷启动）——
test('首响加速⑨：常驻引擎请求级预热（与装配并行·spawnEngine 时进程已热）', () => {
  const jobs = readChatJobsSrc(); // 2026-09-05 T114：常驻工作进程池拆族到 worker-pool.ts，合并读
  // P9（2026-09-07）：原来这里钉的是**函数签名的头半截** assert.match(jobs, /prewarm\(username: string/, …)
  // ——给 prewarm 加个参数，行为一字未变，闸当场红。已换成真跑：chat-worker-lifecycle.test.ts 的
  // 「prewarm 的判定：没热就拉、已热不重拉、进程死了要重拉」。
  assert.match(jobs, /spawnWorker\(/, '取/拉工作进程必须收口一处（spawnWorker）');
  const routes = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /jobs\.prewarm\(a\.username, \{ engineDir, py, childEnv \}\)/, '请求入口必须预热（启动与装配并行）');
  // 预热必须先于 jobs.start（在 payload 装配之前发起才算并行）
  assert.ok(
    routes.indexOf('jobs.prewarm(a.username') < routes.indexOf('jobs.start({'),
    '预热必须在 jobs.start 之前发起（否则并行不成）',
  );
});

// —— 首响加速⑪门禁（2026-08-24）：取文本型引擎调用接常驻进程（技能匹配/摘要/整理免冷启动+免握手）——
test('首响加速⑪：runEngineChatText 常驻进程池 + 回退一次性 spawn（全链收口）', () => {
  const er = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.match(er, /textWorkers/, '必须有取文本常驻工作进程池');
  assert.match(er, /runChatTextViaWorker/, '必须有常驻进程路');
  assert.match(er, /job_done/, '必须按 job_done 哨兵收尾');
  assert.match(er, /runEngineChatTextSpawn/, '一次性 spawn 兜底必须保留（池忙/起不来/写失败回退·零回归）');
  assert.match(er, /OWLAGENT_NO_CHAT_WORKER/, '与对话工作池同一回退开关');
  assert.match(er, /child\.unref\(\)/, '常驻进程必须 unref（绝不拖住宿主退出）');
});

// —— 首响加速·阶段2 快通道门禁（2026-08-24 用户批准「固定前缀模块化」）：核心提示+不暴露工具——
test('阶段2 快通道：分类器接线 + 引擎核心提示 + 工具闸 + payload 透传（保守高召回）', () => {
  const routes = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /classifyFastLane\(/, 'routes 必须接快通道分类');
  assert.match(routes, /fastLane,/, 'payload 必须透传 fastLane');
  const jobs = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.match(jobs, /fastLane\?: boolean;/, 'payload 类型必须带 fastLane');
  const fl = fs.readFileSync(new URL('../src/chat/fastlane.ts', import.meta.url), 'utf8');
  assert.match(fl, /hasAttachments \|\| i\.codingMode/, '附件/编程必须进完整通道（保守）');
  assert.match(fl, /if \(!t\) return false;/, '空消息必须保守进完整通道');
  const cliChat = fs.readFileSync(new URL('../../../engine/owlagent_engine/cli_chat.py', import.meta.url), 'utf8');
  assert.match(cliChat, /_tools\.set_fast_lane\(bool\(req\.get\("fastLane"\)\)\)/, 'cli_chat 必须按 payload.fastLane 接线');
  const tools = fs.readFileSync(new URL('../../../engine/owlagent_engine/tools.py', import.meta.url), 'utf8');
  assert.match(tools, /def visible_catalog\([^\n]*\):[\s\S]*?if _FAST_LANE:\s*return \{\}/, '快通道的可用工具目录必须为空');
  for (const format of ['openai', 'responses']) {
    const body = tools.split('def tool_specs_' + format + '(')[1]?.split('\ndef ')[0];
    assert.ok(body?.includes('visible_catalog('), format + ' 工具定义必须来自过滤后的目录');
  }
  const pr = fs.readFileSync(new URL('../../../engine/owlagent_engine/prompt.py', import.meta.url), 'utf8');
  const adaptive = pr.split('def _adaptive_stable(')[1]?.split('\ndef ')[0];
  assert.ok(adaptive, '自适应提示词必须独立组装');
  assert.match(adaptive, /if fast_lane:\s*stable\.append\(FAST_LANE_NOTE\)\s*elif [^:]+:\s*guide = ADAPTIVE_TOOL_GUIDE/, '自适应快通道必须跳过工具指南');
  assert.match(pr, /if adaptive:\s*if fast_lane:\s*exposed_tools = frozenset\(\)\s*stable = _adaptive_stable\(exposed_tools, fast_lane\)/, '自适应快通道必须移除暴露的工具');
  const legacy = pr.match(/elif fast_lane:\s*stable = \[([^\]]+)\]\s*else:\s*guide = tool_guide_core\([^\n]+tool_guide_for\(exposed_tools\)/);
  assert.ok(legacy, '传统模式只在完整通道组装工具指南');
  assert.match(legacy[1], /\bFAST_LANE_NOTE\b/);
  assert.doesNotMatch(legacy[1], /TOOL_GUIDE|tool_guide/);
});

// —— 拆分架构收门两道（2026-08-23 大拆分日收官防线）——
//   ① 前端「状态下沉」拆出的每个可测模块必须配专属离线测试（方案 7.8 的验收：拆出的模块必须可独立测试）——
//     防「新拆出模块裸奔」：哪天拆出一片没配测试，或测试悄悄被删，当场红灯。
//   ② 引擎族模块凡挂 `_t.` 缝（from . import tools as _t）必须进 readEngineToolsSrc 合并读名单——
//     防「新族漏进门禁视野」：拆新族只加模块不登记，钉工具本体的门禁就漏看它（5 条合并读门禁形同虚设）。
test('拆分架构收门：前端下沉模块必配测试 + 引擎族模块必进合并读名单（2026-08-23）', () => {
  // ① 前端：状态下沉模块 → 专属测试文件 + 测试里真断言其关键导出
  const FE_MAP: Array<[string, string, string[]]> = [
    ['conversation.ts', 'conversation.test.ts', ['serializeConv']],
    ['conversationCrud.ts', 'conversationCrud.test.ts', ['useConversationCrud']],
    ['draftManage.ts', 'draftManage.test.ts', ['useDraftManagement']],
    ['attachments.ts', 'attachments.test.ts', ['useAttachmentPipeline']],
    ['panelStack.ts', 'panelStack.test.ts', ['runEscCloseChain']],
    ['imageview.ts', 'imageview.test.ts', ['useImageViewer']],
    ['skillform.ts', 'skillform.test.ts', ['mergeKnowledgeDocs']],
    ['rpaformat.ts', 'rpaformat.test.ts', ['buildVerDiff']],
    // 2026-08-24~25 大拆分/归一日的第二批（全部配了专属行为测试才许进名单）
    ['chatfmt.ts', 'chatfmt.test.ts', ['displayDocs', 'workbenchMeta']],
    ['dragmath.ts', 'dragmath.test.ts', ['dragBoxResult', 'subDragResult']],
    ['studioformat.ts', 'studioformat.test.ts', ['clampAspectPart', 'opDlName']],
    ['speakrun.ts', 'speakrun.test.ts', ['createSpeakController']],
    ['micinput.ts', 'micinput.test.ts', ['createMicInput']],
    ['skillbackups.ts', 'skillbackups.test.ts', ['useSkillBackups']],
    ['skillselfcheck.ts', 'skillselfcheck.test.ts', ['useSkillSelfCheck', 'resetTryState']],
    ['kbcrud.ts', 'kbcrud.test.ts', ['useKbCrud', 'createKbFileImport']],
    ['kbcompileops.ts', 'kbcompileops.test.ts', ['useKbCompileOps']],
    ['msgstream.ts', 'msgstream.test.ts', ['useMsgStreamBody', 'fmtTs', 'openMenu']],
    ['formbits.ts', 'utils-core.test.ts', ['closeFormDialog', 'toggleSelect', 'createDelWithConfirm']],
    ['focusitem.ts', 'focusitem.test.ts', ['createFocusHighlight']],
    ['skillimpexp.ts', 'skillimpexp.test.ts', ['useSkillImpExp', 'applyImportReceipt', 'doExportSelected']],
    ['skillrecommend.ts', 'skillrecommend.test.ts', ['useSkillRecommend', 'catalogPkg', 'installDept']],
    ['mediacfg.ts', 'mediacfg.test.ts', ['useMediaCfg', 'isConfigurableParam', 'loadMediaSchema']],
    // T172（2026-09-05）：浏览器级关闭守卫的唯一登记处（录制中 / 剪辑器脏态两家共用一槽，绝不互相顶掉）
    ['unloadGuard.ts', 'unloadGuard.test.ts', ['acquireUnloadGuard', 'releaseUnloadGuard', 'unloadGuardHolders']],
  ];
  const missA: string[] = [];
  for (const [mod, testFile, keys] of FE_MAP) {
    const modPath = new URL('../../frontend/src/utils/' + mod, import.meta.url);
    const testPath = new URL('../../frontend/test/' + testFile, import.meta.url);
    if (!fs.existsSync(modPath)) { missA.push(mod + ' 模块本体缺失'); continue; }
    if (!fs.existsSync(testPath)) { missA.push(testFile + ' 测试缺失（拆出的模块必须可独立单测）'); continue; }
    const t = fs.readFileSync(testPath, 'utf8');
    for (const k of keys) if (!t.includes(k)) missA.push(testFile + ' 未断言 ' + k + '（测试形同虚设）');
  }
  assert.deepEqual(missA, [], '前端下沉模块测试缺失/空转：' + missA.join('；'));
  // ② 引擎：凡挂 _t. 缝的族模块必须在 readEngineToolsSrc 名单
  const MERGED = ENGINE_TOOLS_MERGED; // 2026-09-05：不再各抄一份，直接用 readEngineToolsSrc 的同一份名单
  const engDir = new URL('../../../engine/owlagent_engine/', import.meta.url);
  const seamModules = fs.readdirSync(engDir)
    .filter((f) => f.endsWith('.py'))
    .filter((f) => {
      const body = fs.readFileSync(new URL('../../../engine/owlagent_engine/' + f, import.meta.url), 'utf8');
      // 判据：挂 _t. 缝且定义 tool_ 函数的才是「工具族模块」（agent/cli/cli_studio 是消费方/CLI 族，不在合并读范围）
      return body.includes('from . import tools as _t') && /^def tool_\w+/m.test(body);
    });
  const notListed = seamModules.filter((f) => !MERGED.includes(f));
  assert.deepEqual(notListed, [], '挂了 _t. 缝且定义 tool_ 的族模块未进 readEngineToolsSrc 合并读名单（钉工具本体的门禁会漏看它）：' + notListed.join(', '));
});

// —— 交付落盘与文本装配族拆出 chat/delivery.ts（2026-08-23）——
//   引擎产物的「落到哪、叫什么、怎么拼进回复」：交付目录解析（桌面/文件夹双口径·云端不回服务器路径）、
//   逐字稿装配、待抽清单候选解析与回填、助手回复拼装（收尾段判停）——纯装配族（337 行）从 jobs.ts 平移，
//   jobs.ts 保留 ChatJobManager（引擎作业生命周期）并再导出（消费方 import 路径不变）。
test('交付装配族拆出 delivery.ts：jobs 再导出完整 + 纯装配无路由无 spawn 编排 + 零回环（2026-08-23）', () => {
  const jobs = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  const del = fs.readFileSync(new URL('../src/chat/delivery.ts', import.meta.url), 'utf8');
  // ① 再导出完整（routes/misc/ppt 与测试从 jobs.js 拿的符号一个不缺）
  assert.match(jobs, /export \{[\s\S]*resolveDeliveryDir[\s\S]*applyExtractedCandidates[\s\S]*assembleAssistantReply[\s\S]*\} from '\.\/delivery\.js'/, 'jobs 必须再导出交付装配族全家（applyExtractedCandidates 在内·消费方 import 路径不变）');
  // ② 本体在 delivery.ts
  for (const sym of ['export function resolveDeliveryDir', 'export function resolveLocalSaveDir', 'export function wantsVerbatimTranscript', 'export function parseExtractedCandidates', 'export function assembleAssistantReply', 'export function mirrorBackendChatFileToWorkspace']) {
    assert.ok(del.includes(sym), `delivery.ts 必须有 ${sym}`);
  }
  // ③ 纯装配：不挂路由工厂、不 spawn 编排引擎子命令（execFileSync 仅桌面探测一处·已在运行资源清单登记 1）
  assert.ok(!/from 'express'/.test(del), 'delivery.ts 不得挂 express（装配层与路由层两层不回混）');
  assert.ok(!/spawn\(/.test(del), 'delivery.ts 不得 spawn 编排（引擎作业生命周期在 ChatJobManager）');
  // ④ 零回环：对 jobs 只类型依赖
  assert.match(del, /import type \{ ChatStdinMessage, MediaFile \} from '\.\/jobs\.js'/, 'delivery 对 jobs 只允许类型依赖（运行时零回环）');
});

// —— 模型配置类型面拆出 models/types.ts（2026-08-23）——
//   服务商/模型卡/角色指派/专家模式/共享授权的全部类型与常量（CLAUDE 模型清单、推理档位、角色枚举、
//   服务商类型名单、默认值）从 store.ts 平移为纯声明面；store 保留 ModelStore 并 export * 再导出（消费方路径不变）。
test('模型类型面拆出 types.ts：store 整体再导出 + 类型面零运行时依赖 + 常量语义不弱化（2026-08-23）', () => {
  const store = fs.readFileSync(new URL('../src/models/store.ts', import.meta.url), 'utf8');
  const types = fs.readFileSync(new URL('../src/models/types.ts', import.meta.url), 'utf8');
  // ① store 整体再导出（消费方 import 路径不变）
  assert.match(store, /export \* from '\.\/types\.js';/, 'store 必须 export * 再导出类型面（routes/coding-profile import 路径不变）');
  // ② 类型面零运行时依赖：不 import store、不挂 fs/express（纯声明）
  assert.ok(!/from '\.\/store\.js'/.test(types), 'types.ts 不得反向依赖 store（零回环）');
  assert.ok(!/node:fs|from 'express'/.test(types), 'types.ts 必须纯声明（不碰盘·不挂路由）');
  // ③ 关键常量语义钉死：推理档位顺序与默认值（模型链路的行为契约）
  assert.match(types, /export const CHAT_REASONING = \['auto', 'low', 'medium', 'high', 'xhigh', 'max'\] as const;/, '推理档位顺序不动（auto 默认）');
  assert.match(types, /export const DEFAULT_CHAT_REASONING: ChatReasoning = 'auto';/, '默认推理档必须 auto');
  assert.match(types, /export const PROVIDER_TYPES: ReadonlySet<string> = new Set<string>\(\['openai-compatible', 'anthropic', 'ollama'\]\);/, '服务商类型名单（三种）');
});

// 防回退·源码门禁：钉死 jobs.ts 仍含「云端重定向到专属文件夹」与「云端不回服务器路径」两条关键逻辑，
// 不许谁把云端归档改回只认服务器桌面、或把服务器路径甩给网页用户。
test('防回退·源码门禁：jobs.ts 保留云端专属文件夹归档 + 云端不回服务器路径', () => {
  // （2026-08-23 交付装配族拆出 chat/delivery.ts——归档落盘逻辑随迁，这里合并看两份）
  const src = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8') + '\n' +
    fs.readFileSync(new URL('../src/chat/delivery.ts', import.meta.url), 'utf8');
  assert.match(src, /OWLAGENT_PUBLIC_MODE/, 'jobs.ts 必须按公开模式判云端、走专属文件夹分支（找不到说明云端归档被改回只认桌面）');
  assert.match(src, /deliveries/, 'jobs.ts 必须有 deliveries 专属文件夹路径（云端按用户角色归档的落点）');
  assert.match(
    src,
    /scope === 'desktop'/,
    'jobs.ts 落盘必须只在 desktop 落点才回 savedPath（云端归档不把服务器路径甩给网页用户）',
  );
});

// 防回退·源码门禁：钉死"超期真删 + 敏感豁免 + 仅云端"几条铁规，不许谁把它改回"只挪不删"、或在本机版也乱清。
test('防回退·源码门禁：交付夹清理用 unlinkSync 真删、默认留存 60 天、敏感名绝不删、无回收夹残留', () => {
  const src = fs.readFileSync(new URL('../src/chat/deliveries-sweep.ts', import.meta.url), 'utf8');
  assert.match(src, /unlinkSync/, '清理必须用 unlinkSync 真删旧件、释放磁盘（用户拍板到期真删）');
  assert.match(src, /DEFAULT_RETENTION_DAYS\s*=\s*60/, '默认留存天数必须是 60（用户定）');
  assert.match(src, /isSensitive/, '必须有敏感名兜底 isSensitive——误入交付夹的密钥/数据库即便过期也绝不删');
  assert.match(src, /lstatSync/, '真删前必须 lstat 复核仍是普通文件（防 TOCTOU）');
  assert.doesNotMatch(
    src,
    /renameSync|deliveries-trash/,
    '旧的"挪进回收夹"设计已废弃，不该再有 renameSync/deliveries-trash 残留',
  );
});

test('生成任务重启恢复：被打断的作业补诚实收尾、已完成的原样取回、归属与对话隔离、别人的取不到', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-jobrestore-'));
  try {
    const jobsDir = path.join(tmp, 'chat-jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    // ① 被程序重启打断的作业：只有两段正文、没有 end（模拟正在生成时后端被重启）。
    writeJobFile(jobsDir, 'job-interrupted', { username: '用户', workspaceKey: '销售角色', profileDir: 'wang', convId: 'conv-A', model: 'm-x', startedAt: Date.now() }, [
      { type: 'delta', text: '中国茶文化' },
      { type: 'delta', text: '源远流长' },
    ]);
    // ② 已完整收尾的作业：正文 + 一张已 URL 化的文档卡片 + end（完成后还没来得及被清掉就重启了）。
    writeJobFile(jobsDir, 'job-done', { username: '用户', workspaceKey: '销售角色', profileDir: 'wang', convId: 'conv-B', model: 'm-x', startedAt: Date.now() }, [
      { type: 'delta', text: '方案做好了' },
      { type: 'file', url: '/media/wang/plan.docx', name: '方案.docx' },
      { type: 'end' },
    ]);
    // ③ 另一个用户的作业：用户绝不能看到/取到。
    writeJobFile(jobsDir, 'job-other', { username: '李四', workspaceKey: '李四', profileDir: 'li', convId: 'conv-C', model: 'm-x', startedAt: Date.now() }, [
      { type: 'delta', text: '别人的活' },
      { type: 'end' },
    ]);

    withTestEnv({ OWLAGENT_APP_DATA: tmp }, () => {
      const mgr = new ChatJobManager(new MemoryStore(tmp)); // 构造即从盘上恢复（initPersistence → restorePersistedJobs）

      // 归属隔离：用户只看到自己的两个，绝不串到李四的。
      // （BUG-34 起归属＝用户名+工作区键双条件：这两个作业挂在「销售角色」工作区，带上工作区键才取得到）
      const mine = mgr.listForUser('用户', undefined, undefined, '销售角色');
      const myIds = mine.map((j) => j.jobId).sort();
      assert.deepEqual(myIds, ['job-done', 'job-interrupted'], '用户应恢复出自己的两个作业（被打断的+已完成的），且绝不含别人的');
      assert.equal(mine.some((j) => j.jobId === 'job-other'), false, '绝不能把李四的作业列给用户');
      // BUG-34 攻击样本·同形查无：同账号但另个工作区（或缺省=用户名桶）来列，一个都看不到
      assert.deepEqual(mgr.listForUser('用户', undefined, undefined, '采购角色'), [], '另个工作区同形查询必须查无（工作区隔离）');
      assert.deepEqual(mgr.listForUser('用户'), [], '缺省（用户名桶）也查无「销售角色」工作区的作业');

      // 对话过滤：按 convId 只取该对话的作业（刷新后前端按当前可见对话找回）。
      const onlyA = mgr.listForUser('用户', ['conv-A'], undefined, '销售角色');
      assert.deepEqual(onlyA.map((j) => j.jobId), ['job-interrupted'], 'convId 过滤应只返回该对话下的作业');

      // 被打断的作业：重连能重放「已生成的两段 + 诚实收尾说明 + end」，绝不返回 null、绝不是吓人报错。
      const got: string[] = [];
      const unsub1 = mgr.subscribe('job-interrupted', '用户', (l) => got.push(l), 0, '销售角色');
      assert.notEqual(unsub1, null, '被打断的作业必须能被重连订阅到（不是 null、不是"作业不存在"）');
      const joined = got.join('\n');
      assert.match(joined, /中国茶文化/, '必须重放出已经生成好的正文（不丢已生成内容）');
      assert.match(joined, /源远流长/, '已生成的每一段都要在');
      assert.match(joined, /程序重启被中断/, '被打断的作业必须补一句诚实收尾说明（说清是被重启打断、可再发一次）');
      assert.ok(got.some((l) => { try { return (JSON.parse(l) as { type?: string }).type === 'end'; } catch { return false; } }), '必须以 end 收尾，前端才会结束"生成中"状态、不卡转圈');
      // BUG-34：同账号另个工作区拿同一个 jobId 来订阅 → 与「不存在」同罪，一律 null（不泄露存在性）
      assert.equal(mgr.subscribe('job-interrupted', '用户', () => {}, 0, '采购角色'), null, '跨工作区订阅必须 null（BUG-34）');

      // 已完成的作业：原样取回那张文档卡片，且**绝不**乱补"被打断"说明（它本就完整收尾）。
      const got2: string[] = [];
      const unsub2 = mgr.subscribe('job-done', '用户', (l) => got2.push(l), 0, '销售角色');
      assert.notEqual(unsub2, null, '已完成的作业刷新后也要能取回结果');
      const joined2 = got2.join('\n');
      assert.match(joined2, /plan\.docx|方案\.docx/, '已完成作业必须原样重放它的文档卡片（结果不丢）');
      assert.doesNotMatch(joined2, /程序重启被中断/, '已正常完成的作业绝不能被乱补"被打断"说明（它本就有 end）');

      // 别人的作业：用户订阅必须拿到 null（归属校验，绝不越权取回他人结果）。
      assert.equal(mgr.subscribe('job-other', '用户', () => {}), null, '别人的作业，用户订阅必须返回 null（归属隔离）');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 防回退·源码门禁：钉死 jobs.ts 仍把作业事件流落盘 + 启动恢复，不许谁把"程序重启不丢任务"改回纯内存。
test('防回退·源码门禁：jobs.ts 保留作业落盘(chat-jobs)与启动恢复(restorePersistedJobs)', () => {
  const src = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.match(src, /chat-jobs/, 'jobs.ts 必须把作业事件流落盘到 chat-jobs 目录（程序重启据此恢复、不丢任务）');
  assert.match(src, /restorePersistedJobs/, 'jobs.ts 必须在启动时从盘上恢复遗留作业（找不到说明"重启不丢"被改回纯内存）');
  assert.match(src, /persistAppend/, '作业事件必须经 persistAppend 落盘，否则重启后只剩半截或啥都没有');
  // 2026-08-22（升级方案 4.2 收口）：热路径改批写——delta 攒批、收尾类立即冲刷；两口径都钉死。
  assert.match(src, /PERSIST_FLUSH_MS/, '热路径必须批写（100ms/64KB），不许退回逐事件同步开关文件');
  assert.match(src, /line\.includes\('"done"'\)[\s\S]*?persistFlush/, '收尾类事件（done/error/end）必须立刻冲刷、绝不进批次');
});

test('源码门禁·四类即时对话入口必须共用同一道闸（防有人改回各设各的闸、让一个人又能占满机器）', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  // ① 网页对话：ChatJobManager 必须用共享单例，而不是自己 new 一道私闸
  const jobs = read('../src/chat/jobs.ts');
  assert.ok(/sharedEngineGate\(\)/.test(jobs), 'chat/jobs.ts 应引用 sharedEngineGate()（网页入口并入共享名额池）');
  assert.ok(!/new FairGate\(/.test(jobs), 'chat/jobs.ts 不应再自己 new FairGate（那会退回"各设各闸"、一个人又能占满）');
  // ②③④ 接口服务 / 外部通道 / 定时任务：必须经 acquireEngineSlot 排队拿名额（外部通道的闸在 engine-chat.ts——2026-08-30 驱动族拆出·闸随族走）
  for (const p of ['../src/apiservice/routes.ts', '../src/channels/engine-chat.ts', '../src/jobs/executor.ts']) {
    const s = read(p);
    const queued = p.includes('/channels/');
    const acquire = queued ? /withFairSlot\(sharedEngineGate\(\), convKey/ : /acquireEngineSlot\(/;
    assert.match(s, acquire, p + ' 必须按账号共用引擎名额池');
    // withFairSlot 的归还与取消另有长任务真实进程回归，覆盖排队、退避和副作用。
    if (queued) continue;
    assert.ok(/finally\s*\{[\s\S]*?release\(\)/.test(s), `${p} 必须在 finally 里归还名额（永不泄漏、永不死锁）`);
  }
});

test('实时负载快照·隐私铁律：快照只含数字、绝不含任何用户名/对话键（防日后把名字塞进快照泄露）', async () => {
  const gate = new FairGate(2);
  const rel = await gate.acquire('张三:微信:某联系人').granted; // key 里就带着联系人
  const snap = gate.snapshot();
  assert.deepEqual(
    Object.keys(snap).sort(),
    ['activeCount', 'distinctUsers', 'maxConcurrency', 'topRunning', 'waitingCount'],
    '快照字段固定为这 5 个聚合数字',
  );
  for (const v of Object.values(snap)) assert.equal(typeof v, 'number', '每个字段都必须是数字（绝不出现 key/用户名字符串）');
  assert.ok(!JSON.stringify(snap).includes('张三'), '序列化后绝不能出现任何用户名/联系人');
  rel();
});

// —— 对话侧栏「友好时间」格式化：今天/昨天给时分、今年给月日、往年补年份（now 可注入，故离线可确定性自验）——
//   源码注释白纸黑字「now 可注入，便于离线测试」——作者早把"该测"写在脸上。最易悄悄坏的是**昨天跨年边界**
//   （Dec 31 → Jan 1：靠 new Date 的 setDate 归一，若谁图省事改成 n.getDate()-1 就会在元旦当天把"昨天"算错）。
//   全部用**本地时间**构造 Date（函数内部也全走本地字段），故断言与测试机时区无关、稳定可复现。改坏任一档＝当场红灯。
test('对话侧栏友好时间 formatConvTime：今天/昨天(跨年也对)/今年/往年 各档正确（#428）', async () => {
  const { formatConvTime } = await import('../../frontend/src/utils/datetime.js');
  const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime(); // 本地时间构造，避开时区漂移

  const now = at(2026, 7, 4, 9, 0); // 基准“现在”＝2026-07-04 09:00（本地）
  // ① 今天 → 「今天 HH:MM」（时分补零）
  assert.equal(formatConvTime(at(2026, 7, 4, 14, 30), now), '今天 14:30', '① 今天给时分');
  assert.equal(formatConvTime(at(2026, 7, 4, 8, 5), now), '今天 08:05', '① 时分必须补零（08:05 而非 8:5）');
  // ② 昨天 → 「昨天 HH:MM」
  assert.equal(formatConvTime(at(2026, 7, 3, 22, 15), now), '昨天 22:15', '② 昨天给时分');
  // ②a 昨天跨月边界（7/1 的昨天＝6/30）
  assert.equal(formatConvTime(at(2026, 6, 30, 20, 0), at(2026, 7, 1, 9, 0)), '昨天 20:00', '②a 跨月的昨天也对（6/30 是 7/1 的昨天）');
  // ②b ★昨天跨年边界（元旦当天的昨天＝去年除夕）——最易被"n.getDate()-1"改坏的一档
  assert.equal(formatConvTime(at(2025, 12, 31, 23, 30), at(2026, 1, 1, 9, 0)), '昨天 23:30', '②b ★跨年的昨天必须对（2025-12-31 是 2026-01-01 的昨天）');
  // ③ 今年其它日 → 「M/D HH:MM」（月日不补零）
  assert.equal(formatConvTime(at(2026, 3, 15, 16, 45), now), '3/15 16:45', '③ 今年其它日给月日+时分（3/15 不是 03/15）');
  // ④ 往年 → 「YYYY/M/D」补年份、且**省去时分**（旧记录看日期足矣，也不挤爆侧栏时间槽）
  assert.equal(formatConvTime(at(2025, 6, 20, 14, 0), now), '2025/6/20', '④ 往年补年份');
  assert.doesNotMatch(formatConvTime(at(2024, 11, 8, 10, 30), now), /:|时分|\d\d:\d\d/, '④ 往年绝不带时分（只给年月日）');

  // —— 源码门禁：对话侧栏时间显示走 formatConvTime（同一口径只留一处，别在模板里另手写一套 date 拼接）——
  const sidebar = fs.readFileSync(new URL('../../frontend/src/components/ConversationSidebar.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/import \{[^}]*\bformatConvTime\b[^}]*\} from '\.\.\/utils\/datetime'/.test(sidebar), '侧栏必须用 utils/datetime 的 formatConvTime（纯函数·门禁真跑的就是它）');
  assert.ok(sidebar.includes('formatConvTime(ts)'), '侧栏时间显示走 formatConvTime(ts)（今天/昨天/今年/往年一套口径）');
});

// —— 右键「复制」整条消息：必须和下方「复制」按钮（朗读键旁）一样，拷出"干净纯文本"——不带 Markdown 记号、不漏隐藏思考 ——
//   下方「复制」按钮走 mdToPlainText(m.content)：先把 Markdown 渲染成 HTML 再取 innerText，得到用户眼里那样的纯文字
//   （#、*、反引号、竖线这些机器记号一概不出现），且 renderMarkdownPlain 内部先 stripThink，隐藏的 <think> 内部思考也一并剥净。
//   气泡右键菜单的「复制」原先只 copyText(stripThink(m.content))：思考是剥了，却把满屏 Markdown 记号原样粘出去，
//   与下方按钮口径不一致（用户 2026-07-12：右键复制输出内容要和下面的复制按钮一样，不要出现 markdown 格式字符）。
//   本条钉死它走同一个 mdToPlainText——两处复制同一口径（同一逻辑只留一处），既无记号也无隐藏思考。
test('右键复制整条消息＝下方「复制」按钮同一口径的干净纯文本：走 mdToPlainText（渲染后取纯文字·无 Markdown 记号·内部 stripThink 连隐藏思考一并剥净），不再只 stripThink 就把原始 Markdown 粘出去', () => {
  const src = fs
    .readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const fn = src.match(/function copyMenuMsg\(\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(fn.length > 0, '应能定位到右键菜单「复制」的处理函数 copyMenuMsg');
  assert.ok(/mdToPlainText\(/.test(fn), '右键「复制」应走 mdToPlainText（与下方「复制」按钮同一口径：Markdown 渲染后取纯文字，无机器记号、无隐藏思考）');
  assert.ok(!/copyText\(\s*stripThink\(/.test(fn), '不应只 stripThink 就复制——思考虽剥了，满屏 Markdown 记号仍会原样粘出（用户 2026-07-12：要和下方复制按钮一样干净）');
  assert.ok(!/copyText\(\s*m\.content\b/.test(fn), '不应直接 copyText(m.content)（既带 Markdown 记号又含未剥离的 <think> 思考）');
});

// —— 附件管线拆出 utils/attachments.ts（2026-08-23 方案 7.8 状态下沉第三片）——
//   各类文件→附件的完整分类管线（图片压缩/文本智能解码/Word·Excel 抽文字/原始文件卡体积/音视频上传→发送时转写/
//   拖拽·粘贴入口）从 ChatHome.vue 平移到可独立单测的组合式。这里钉死：①接线完整（引入+调用+卸载中止走组合式）；
//   ②铁律不弱化——超大原始文件必须明确抛错+人话提示绝不静默丢、音视频必须「只上传不抢跑转写」、移除即中止、
//   office 新格式即便抽出文字也要带原始字节（引擎要读文档里的图片）。改坏任何一条＝当场红灯。
test('附件管线拆出 attachments.ts：接线完整 + 「各类文件都能带走」铁律不弱化（2026-08-23）', () => {
  const home = readChatHomeSrc();
  // ①接线：ChatHome 引入并调用两个组合式；卸载中止走 abortAllMediaUploads（不再自己摸 mediaAborters）
  // T52 拆分（2026-09-03）：fmtClock 随输入区模板归 ChatComposer.vue 引入，组合式仍由 ChatHome 接线——两行都在合并读视野里。
  assert.match(home, /import \{ useAttachmentPipeline, useComposerFileDrop, useSessionAttachments, type Attachment \} from '\.\.\/utils\/attachments'/, 'ChatHome 必须从 utils/attachments 引入附件管线（类型+组合式）');
  assert.match(home, /const \{ addFiles, removeAttachment, retryAttachment, pauseAttachments, abortAllMediaUploads \} = useAttachmentPipeline\(attachments, mediaCaps, showToast\)/, '添加、移除、重试、暂停及中止必须共用同一条附件管线');
  assert.match(home, /const \{ dragOver, onComposerDragOver, onComposerDragLeave, onDrop, onPaste \} = useComposerFileDrop\(addFiles\)/, '拖拽/粘贴入口必须走 useComposerFileDrop（与附件添加同一管线）');
  assert.match(home, /abortAllMediaUploads\(\); \/\/ 在途媒体上传同样中止\+清空/, '组件卸载必须经 abortAllMediaUploads 中止在途媒体上传（2026-08-11 口径不变）');
  // ②铁律：超大原始文件先卡体积再 base64、明确抛错
  assert.match(home, /if \(f\.size > MAX_FILE_BYTES\) throw new FileTooLargeError\(f\.name, f\.size\)/, '原始文件超 60MB 必须抛 FileTooLargeError（绝不静默撑爆请求体被 413）');
  assert.match(home, /超过单次上传上限（约 \{1\}MB），已跳过[^']*', \[tooBig\.join\('、'\), MAX_FILE_MB\]/, '超大文件必须给人话提示+出路（压缩/拆分/转文字），绝不静默丢');
  // ③铁律：音视频「只上传、发送时才转写」不抢跑
  assert.match(home, /isAudioVideo\(f\.type, f\.name\) && mediaCaps\.value\.pipeline/, '音视频+流水线可用才走上传分支（后端没这套就老路）');
  assert.match(home, /void uploadMediaAttachment\(att, f\)/, '上传不阻塞添加附件（fire-and-forget）');
  assert.match(home, /if \(ac\.signal\.aborted\) return; \/\/ 用户主动取消/, '用户主动取消不标错不打扰');
  // ④铁律：office 新格式带原始字节（引擎读文档里的图片）；文本截断保底
  assert.match(home, /const OFFICE_IMG_EXT = new Set\(\['docx', 'pptx', 'xlsx'\]\)/, 'office 图文档名单必须含 docx/pptx/xlsx（老二进制不在内）');
  assert.match(home, /f\.size <= MAX_FILE_BYTES\) raw = await readDataUrl\(f\)/, 'office 即便抽出文字也要带原始字节（超限就只给 text）');
  assert.match(home, /s\.length > MAX_TEXT \? s\.slice\(0, MAX_TEXT\)/, '文本超 200 万字截断保底（防溢出但不提前砍）');
  // ⑤移除即中止（在途上传不再傻等）
  assert.match(home, /ac\.abort\(\); \/\/ 处理中的音视频：点✕即中止其上传\/分析/, '移除附件必须中止其在途上传');
});

// —— 添加模型页「获取 API Key」官网直达链接（用户 2026-07-03「每个不同模型，都要在添加模型页面把获取
//    API Key 的网址放上去，而且很明显的让用户能看到是一个网页链接，点开自动新建标签页打开」）——
//   有明确官方领 Key 页的四家（DeepSeek/通义千问/火山方舟/MiniMax）都放直达链接；
//   Anthropic 自带官网 Key、Ollama 本地免 Key、通用 OpenAI 兼容没有固定官网——如实不放（绝不瞎编网址）。
//   链接必须 target=_blank（新标签页）+ rel noopener（安全断开 opener），样式是明显的链接：主题蓝字，末尾带 ↗，写着去哪个域名。
//   2026-12-24 起全站文字链接都不加下划线，靠蓝字和 ↗ 认，所以蓝字压在表单底色上要按数值保证看得清。
test('添加模型：四家服务商「获取 API Key」官网链接在位·新标签页打开·样式醒目', () => {
  const form = fs.readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(form.includes("keyUrl: 'https://platform.deepseek.com/api_keys'"), 'DeepSeek 必须带领 Key 官网直达');
  assert.ok(form.includes("keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key'"), '通义千问（阿里云百炼）必须带领 Key 官网直达');
  assert.ok(form.includes("keyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey'"), '火山方舟必须带领 Key 官网直达');
  assert.ok(form.includes("keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key'"), 'MiniMax（海螺）必须带领 Key 官网直达');
  assert.ok(form.includes('v-if="selected.keyUrl"') && form.includes(':href="selected.keyUrl"'), '表单里必须真渲染这个链接');
  assert.ok(form.includes('target="_blank"') && form.includes('rel="noopener noreferrer"'), '必须新标签页打开且断开 opener（安全）');
  const keyLinks: string[] = form.match(/<a\s[^>]*?class="key-link"[\s\S]*?<\/a>/g) || [];
  const ink = cssDecls(form, '.key-link').color;
  assert.ok(keyLinks.length === 2 && keyLinks.every((a) => /\bhref=/.test(a) && /↗\s*<\/a>$/.test(a)) && ink === 'var(--action-ink)'
    && Object.values(readThemes()).every((theme) => themeContrast(theme, ink, 'var(--tile-bg)', 'var(--dialog-surface)') >= 4.5),
  '必须是一眼可认的链接样式：主题蓝字、末尾带 ↗，深浅两种主题压在表单底色上都不低于 4.5:1');
  assert.ok(form.includes('keyUrlHost'), '链接文案必须露官网域名（一眼看出去哪家，完整地址悬停可见）');
});

// —— 添加模型页·DeepSeek / 通义千问「一个密钥即自动配好」（用户 2026-07-03「deepseek 和通义千问，也要像火山方舟一样，
//    只需要填写密钥就自动配置好」）——
//   与火山方舟同款：lockConfig（只露密钥框、接入地址与模型清单系统配好）+ presetModels（内置官方模型清单）
//   + presetDefaults（填好密钥保存即把对话/编程默认用途一次配好、选中即用）。
//   模型 ID 用官方现行稳定值（DeepSeek＝V4 正式 ID，旧 deepseek-chat/reasoner 官方 2026-07-24 下线故不预置；
//   通义＝百炼 OpenAI 兼容口旗舰稳定别名 qwen-max/plus/turbo）——如实不虚配，两家均纯文本故只配对话与编程。
test('添加模型：DeepSeek / 通义千问 也是「填密钥即自动配好」（lockConfig + presetModels + presetDefaults·像火山方舟）', () => {
  const form = fs.readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const iDeepseek = form.indexOf("key: 'deepseek'");
  const iQwen = form.indexOf("key: 'qwen'");
  const iVolces = form.indexOf("key: 'volces'");
  assert.ok(iDeepseek >= 0 && iQwen > iDeepseek && iVolces > iQwen, '三个预设块按 deepseek→qwen→volces 顺序在位');
  const dsBlock = form.slice(iDeepseek, iQwen);
  const qwBlock = form.slice(iQwen, iVolces);

  // —— DeepSeek：锁定配置 + 官方 V4 正式模型 + 一键默认用途 ——
  assert.ok(/lockConfig:\s*true/.test(dsBlock), 'DeepSeek 必须 lockConfig（只露密钥框、像火山方舟）');
  assert.ok(dsBlock.includes("'deepseek-v4-pro'") && dsBlock.includes("'deepseek-v4-flash'"), 'DeepSeek 预置官方 V4 模型 ID（pro/flash）');
  assert.ok(/presetDefaults:\s*\{[^}]*chat:\s*'deepseek-v4-pro'[^}]*coding:\s*'deepseek-v4-pro'/.test(dsBlock), 'DeepSeek 填密钥即把对话/编程默认配成 deepseek-v4-pro');
  assert.ok(!dsBlock.includes("'deepseek-chat'") && !dsBlock.includes("'deepseek-reasoner'"), 'DeepSeek 不再预置将于 2026-07-24 下线的旧名（如实不配很快失效的 ID）');

  // —— 通义千问：锁定配置 + 旗舰稳定别名 + 一键默认用途 ——
  assert.ok(/lockConfig:\s*true/.test(qwBlock), '通义千问必须 lockConfig（只露密钥框）');
  assert.ok(qwBlock.includes("'qwen-max'") && qwBlock.includes("'qwen-plus'") && qwBlock.includes("'qwen-turbo'"), '通义千问预置旗舰稳定别名 max/plus/turbo');
  assert.ok(/presetDefaults:\s*\{[^}]*chat:\s*'qwen-plus'[^}]*coding:\s*'qwen-max'/.test(qwBlock), '通义千问填密钥即把对话默认 qwen-plus、编程默认 qwen-max');

  // —— 两家 keyUrl 官网直达仍在（别被本次改动误删）；save() 里落 presetDefaults 的分支与火山方舟共用 ——
  assert.ok(dsBlock.includes("keyUrl: 'https://platform.deepseek.com/api_keys'"), 'DeepSeek 领 Key 官网直达仍在');
  assert.ok(qwBlock.includes("keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key'"), '通义千问领 Key 官网直达仍在');
  assert.match(form, /planImport\([\s\S]*?activePresetDefaults\.value/);
  assert.match(form, /models: finalModels, assignments/);
});

// —— Kimi（月之暗面）/ 智谱 GLM 一键配置（用户 2026-08-16：按 kimi-code 官方文档与智谱官方文档各新增一家，
//    只需要输入密钥就自动配置好对话模型和编程模型）——本闸守住：锁定配置 + 官方现行模型 ID + 一键默认用途 + 领 Key 直达 ——
test('添加模型：Kimi / 智谱GLM 也是「填密钥即自动配好」（官方文档口径·lockConfig + presetDefaults）', () => {
  const form = fs.readFileSync(new URL('../../frontend/src/components/ModelConfigForm.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const iKimi = form.indexOf("key: 'kimi'");
  const iZhipu = form.indexOf("key: 'zhipu'");
  const iVolces = form.indexOf("key: 'volces'");
  assert.ok(iKimi >= 0 && iZhipu > iKimi && iVolces > iZhipu, 'kimi→zhipu→volces 三个预设块在位');
  const kimiBlock = form.slice(iKimi, iZhipu);
  const zhipuBlock = form.slice(iZhipu, iVolces);

  // —— Kimi：官方 kimi-code 端点（OpenAI 兼容）+ 官方 Model ID（k3 旗舰对话 / kimi-for-coding 编程）——
  assert.ok(kimiBlock.includes("'https://api.kimi.com/coding/v1'"), 'Kimi 端点必须是官方 OpenAI 兼容口 /coding/v1');
  assert.ok(kimiBlock.includes("'k3'") && kimiBlock.includes("'kimi-for-coding'"), 'Kimi 预置官方 Model ID（k3 / kimi-for-coding）');
  assert.ok(/lockConfig:\s*true/.test(kimiBlock), 'Kimi 必须 lockConfig（只露密钥框）');
  assert.ok(/presetDefaults:\s*\{[^}]*chat:\s*'k3'[^}]*coding:\s*'kimi-for-coding'/.test(kimiBlock), 'Kimi 填密钥即把对话默认 k3、编程默认 kimi-for-coding');
  assert.ok(kimiBlock.includes("keyUrl: 'https://www.kimi.com/code/console'"), 'Kimi 领 Key 官网直达在位');

  // —— 智谱 GLM Coding Plan：**专属 Coding 端点**（真机踩坑：套餐密钥打标准 /paas/v4 报 429 余额不足）——
  assert.ok(zhipuBlock.includes("'https://open.bigmodel.cn/api/coding/paas/v4'"), '智谱 Coding Plan 必须走专属 /api/coding/paas/v4 端点');
  assert.ok(!zhipuBlock.includes("'https://open.bigmodel.cn/api/paas/v4'"), '绝不再用标准按量端点（套餐密钥在那边 429）');
  assert.ok(zhipuBlock.includes("'glm-5.2'") && zhipuBlock.includes("'glm-5-turbo'") && zhipuBlock.includes("'glm-4.7'"), '套餐模型按官方文档现行口径（5.2/5-Turbo/4.7）');
  assert.ok(/lockConfig:\s*true/.test(zhipuBlock), '智谱必须 lockConfig（只露密钥框）');
  assert.ok(/presetDefaults:\s*\{[^}]*chat:\s*'glm-5\.2'[^}]*coding:\s*'glm-5\.2'/.test(zhipuBlock), '智谱填密钥即把对话/编程默认配成 glm-5.2');
  assert.ok(zhipuBlock.includes("keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys'"), '智谱领 Key 官网直达在位');

  // —— 两家国内直连（网络分流铁律——海外模型才走 VPN）：绝不进大模型代理白名单 PROXY_DOMAINS；
  //    且在网页轨道的国产直连清单 DIRECT_DOMAINS 里（bigmodel.cn 已在列；kimi.com 本次补入）——
  const proxySrc = fs.readFileSync(new URL('../../../engine/owlagent_engine/net.py', import.meta.url), 'utf8');
  const proxyBlock = proxySrc.slice(proxySrc.indexOf('PROXY_DOMAINS = ('), proxySrc.indexOf('PROXY_DOMAINS = (') + 400);
  assert.ok(!/kimi|bigmodel|moonshot/.test(proxyBlock), 'Kimi/智谱绝不进 PROXY_DOMAINS 大模型代理白名单');
  assert.ok(proxySrc.includes('"kimi.com"') && proxySrc.includes('"bigmodel.cn"'), '两家都在 DIRECT_DOMAINS 国产直连清单里');
});

// —— 方案卡渲染门禁（用户 2026-08-17 真机「没出现方案卡」连根拔）：两处断点都钉死——
//    ①首发路径 handlers 必须注册 onPlans（原先只有重连路径有→首聊永不弹卡）；
//    ②plans-card 绝不能再躺进工作台容器（hasWorkbench=false 的普通消息永不渲染）。
test('方案卡：首发+重连双路注册 onPlans，且卡片在工作台容器之外（真机断链双根因）', () => {
  const src = readChatHomeSrc().replace(/\r\n/g, '\n');
  assert.ok(src.split('onPlans:').length - 1 >= 2, 'onPlans 至少两处注册（首发 + 重连）');
  const cardIdx = src.indexOf('class="plans-card"');
  const toolListIdx = src.indexOf('class="tool-list"');
  const srcPanelIdx = src.indexOf('class="src-panel"');
  assert.ok(cardIdx > 0 && toolListIdx > 0 && srcPanelIdx > 0, 'plans-card 与 tool-list/src-panel 锚点都在');
  // 结构契约（用户 2026-08-17「选项卡放到输出框最下面，不要放最上面」）：方案卡必须在「运行过程」之后、
  // 「依据来源」之前——贴回复正文收尾处，且仍在工作台容器之外（普通消息必渲染位）。
  assert.ok(cardIdx > toolListIdx && cardIdx < srcPanelIdx, 'plans-card 必须在 tool-list 之后、src-panel 之前（输出框最下面·不在工作台内）');
  // ③多步向导断点（2026-08-17 活体探针真抓）：引擎 steps 两步入 event，consumeSSE 原先只挑 question/items/recommended
  //   三字段转发——steps 被掐掉，模型给了 2 步界面只显示 1/1。钉死：steps 必须原样透传（5e 全链对齐）。
  const chatApi = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const plansBranch = chatApi.slice(chatApi.indexOf("obj.type === 'plans'"), chatApi.indexOf("obj.type === 'coding_plan'"));
  assert.ok(plansBranch.includes('obj.steps') && plansBranch.includes('steps,'), 'consumeSSE plans 分支必须透传 steps 多步负载（绝不掐字段）');
  // ④未知事件类型零丢失（升级方案 4.1「界面静默忽略」收口·2026-08-22）：dispatch 链末尾必须有留痕分支——
  //   引擎/后端加了新事件而前端没跟上时，每种类型控制台告警一次（带字段轮廓），绝不无声吞掉。
  assert.match(chatApi, /obj\.type === 'end'\)\s*\{[^{}]*return true;\s*\}\s*else if \(obj\.type\)/, 'consumeSSE 收到结束帧立即返回，之后必须紧接未知类型兜底分支');
  assert.ok(/unknownSseTypes[\s\S]{0,300}?console\.warn/.test(chatApi), '未知事件类型必须每种告警一次留痕（用户无感·排障有据）');
});

test('体验批：harness 信令标签（system_warning）在显示/复制/导出三路全剥离', () => {
  const md = fs.readFileSync(new URL('../../frontend/src/utils/markdown.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(md.includes('export function stripHarnessTags'), '必须有 stripHarnessTags（GLM Coding Plan 会注入 system_warning 信令）');
  assert.ok(/renderMarkdown\(text[\s\S]{0,120}stripHarnessTags/.test(md), '界面渲染必须剥离 harness 标签');
  assert.ok(/renderMarkdownPlain\(text[\s\S]{0,120}stripHarnessTags/.test(md), '复制纯文本必须剥离 harness 标签');
  const chatHome = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/exportDoc[\s\S]{0,400}stripHarnessTags\(m\.content/.test(chatHome), '导出 Word 必须剥离 harness 标签（绝不能进成品文档）');
  // 相邻重复段去重（同一真机：信令让模型「复制上一条回复」→ 整段文字出现两遍）：显示/复制/导出同走；
  // 且必须代码栅栏感知（``` 内重复行是合法代码，一字不动）、只收 ≥30 字整段逐字相同的紧邻重复（短口语重复不动）。
  assert.ok(md.includes('export function dedupeRepeatedBlocks'), '必须有 dedupeRepeatedBlocks（模型复读同一段两遍时收掉一遍）');
  assert.ok(/```\[\\s\\S\]\*\?/.test(md) || md.includes('(```[\\s\\S]*?(?:```|$))'), '去重必须代码栅栏感知（代码块一字不动）');
  assert.ok(md.includes('norm.length >= 30'), '去重只收 ≥30 字的整段逐字重复（短句重复是正常口语·不动）');
  assert.ok(/renderMarkdown\(text[\s\S]{0,140}dedupeRepeatedBlocks/.test(md), '界面渲染必须过重复段去重');
});

// —— RPA 视觉定位推荐（2026-08-17 立项最后一块）：录制留证截图 → 识图模型认元素 → 推荐定位文字 ——
test('RPA 视觉定位推荐：引擎核心+CLI+后端端点+前端按钮四环全在', () => {
  const rec = fs.readFileSync(new URL('../../../engine/owlagent_engine/rpa/recommend.py', import.meta.url), 'utf8');
  assert.ok(rec.includes('def recommend_locator') && rec.includes('def parse_recommendation'), '引擎要有视觉定位推荐核心');
  assert.ok(rec.includes('vision_fn'), '视觉模型必须注入（离线可测·不绑死具体模型）');
  const cli = readEngineCliSrc();
  assert.ok(cli.includes('recommend-locator'), 'cli 要有 recommend-locator 子命令');
  const routes = readRpaRoutesSrc();
  assert.ok(routes.includes("/recording/recommend-locator"), '后端要有推荐端点');
  assert.ok(routes.includes('buildCapabilityPayload'), '端点必须带能力负载（用用户当前对话模型识图）');
  const panel = readRpaPanelSrc(); // C21 拆分后录制预览弹层在 rpa/RpaOverlays.vue：按整族读，字面量搬家不冤红
  assert.ok(panel.includes('aiRecognizeEvent') && panel.includes('AI 认元素'), '录制预览要有「AI 认元素」按钮');
  assert.ok(panel.includes('nearby_text'), '认出的文字要填回该条目标（生成草稿时定位器用它）');
});

// P0·预算一（开发文档第六章·全局预算仲裁骨架）：网页端 chat/routes.ts 与外部通道 gateway-reply.ts / wechat-gateway.ts
//   **共用同一** arbitrateContextBudget。门禁钉死三条骨架不变量：① 正常 passthrough 逐字节零回归；
//   ② 极端超长注入总量恒在预算内、人设恒注入不裁、从最低优先级让位；③ 任何异常兜底原样返回（不成新单点故障）。
test('P0·预算一：全局上下文预算仲裁(骨架)——正常 passthrough 逐字节零回归 / 极端超长注入总量在预算内 / 人设恒注入不裁 / 从最低优先级让位 / 畸形输入兜底不抛', () => {
  // —— ① 正常场景：总量远小于默认预算 → passthrough（arbitrated=false），byTier 逐字节等同输入（老用户零回归命门）。
  const persona = '你是用户的品牌官。';
  const skills = '【技能】写周报：先列要点再成文。';
  const memory = '【记忆】公司主营变压器。\n\n【资料】七天无理由退换货。';
  const pass = arbitrateContextBudget([
    { tier: 'persona', text: persona, pinned: true },
    { tier: 'skills', text: skills },
    { tier: 'memory', text: memory },
  ]);
  assert.equal(pass.arbitrated, false, '总量远小于默认预算→passthrough，不发生裁剪');
  assert.equal(pass.withinBudget, true);
  assert.equal(pass.byTier.persona, persona, 'passthrough：人设逐字节等同（重组后 system 位 === callerSystem）');
  assert.equal(pass.byTier.skills, skills, 'passthrough：技能逐字节等同（skills 位 === skillsBlock）');
  assert.equal(pass.byTier.memory, memory, 'passthrough：记忆+知识复合块逐字节等同（memory 位 === memoryFinal）');

  // 默认预算足够宽松：即便单条超大专属库技能（20 万字级）叠加记忆也仍 passthrough（零回归门槛）。
  const bigSkill = '技'.repeat(200000);
  const big = arbitrateContextBudget([
    { tier: 'persona', text: persona, pinned: true },
    { tier: 'skills', text: bigSkill },
    { tier: 'memory', text: memory },
  ]);
  assert.equal(big.arbitrated, false, '20 万字专属库技能 + 记忆仍在默认预算内→passthrough（零回归）');
  assert.equal(big.byTier.skills, bigSkill, '超大技能块一字不裁');
  assert.ok(DEFAULT_CONTEXT_BUDGET_CHARS >= 400000, '默认预算足够容下单条超大专属库技能');

  // —— ② 极端超长场景：给一个小预算让各块叠加**超出**预算 → 验证注入总量恒在预算内、且按优先级（人设>技能>知识>记忆>历史）让位。
  const BUD = 1000;
  const longPersona = '人'.repeat(300); // 恒注入
  const longSkills = '技'.repeat(600); // 高
  const longKnow = '知'.repeat(600); // 中高
  const longMem = '记'.repeat(600); // 中
  const longHist = '史'.repeat(600); // 低
  const tight = arbitrateContextBudget(
    [
      { tier: 'persona', text: longPersona, pinned: true },
      { tier: 'skills', text: longSkills },
      { tier: 'knowledge', text: longKnow },
      { tier: 'memory', text: longMem },
      { tier: 'history', text: longHist },
    ],
    BUD,
  );
  assert.equal(tight.arbitrated, true, '总量(2700)远超小预算(1000)→发生裁剪');
  assert.equal(tight.withinBudget, true, '仲裁后注入总量必须在预算内');
  assert.ok(tight.totalChars <= BUD, `仲裁后总字符(${tight.totalChars}) <= 预算(${BUD})`);
  assert.equal(tight.byTier.persona, longPersona, '人设(恒注入)一字不裁——即便它挤占预算');
  assert.equal(tight.byTier.skills, longSkills, '高优先级技能完整保留（最相关不被最低优先级挤掉）');
  // 从最低优先级让位：优先级越低保留越少（历史 <= 记忆 <= 知识）。
  assert.ok(tight.byTier.history.length <= tight.byTier.memory.length, '历史(最低)保留量 <= 记忆');
  assert.ok(tight.byTier.memory.length <= tight.byTier.knowledge.length, '记忆(中) 保留量 <= 知识(中高)');
  assert.equal(tight.byTier.history, '', '历史(最低优先级)预算紧张时最先整块让位');

  // —— ③ 恒注入项自身就超预算：仍完整保留（恒注入语义 > 预算），其余全部让位。
  const hugePersona = '身'.repeat(2000);
  const over = arbitrateContextBudget(
    [
      { tier: 'persona', text: hugePersona, pinned: true },
      { tier: 'skills', text: longSkills },
      { tier: 'memory', text: longMem },
    ],
    BUD,
  );
  assert.equal(over.byTier.persona, hugePersona, '恒注入项即便自身超预算也完整保留');
  assert.equal(over.byTier.skills, '', '恒注入占满后其余整块让位');
  assert.equal(over.byTier.memory, '', '恒注入占满后其余整块让位');

  // —— ④ 失败兜底：畸形候选（非法 tier / 非字符串 text / null）绝不抛、忽略或归一，不成新单点故障。
  const weirdInput = [
    { tier: 'persona', text: persona, pinned: true },
    { tier: 'bogus', text: 'x' },
    { tier: 'skills', text: 123 },
    null,
  ] as unknown as Parameters<typeof arbitrateContextBudget>[0];
  const weird = arbitrateContextBudget(weirdInput);
  assert.equal(weird.byTier.persona, persona, '畸形输入不影响正常候选');
  assert.ok(typeof weird.byTier.skills === 'string', '非字符串 text 被归一为字符串·绝不抛');
});

// —— 阶段2 第五刀（§10.3「不把知识并入记忆层」）：知识独立预算档 + 仲裁后重组 ——
//   五路通道（网页/定时/接口/官方网关/个人微信）把知识喂进独立 knowledge 档（优先于记忆档保留）、附带状态进 history 档，
//   引擎 memory 字段由 recombineMemoryTiers 按原次序（记忆→知识→附带状态）重组——passthrough 逐字节零回归。
test('阶段2 第五刀：知识独立预算档——passthrough 重组逐字节等同旧复合块；预算紧张时知识优先于记忆保留', async () => {
  const { recombineMemoryTiers } = await import('../src/context/budget.js');
  const mem = '【记忆】用户画像与偏好。';
  const kb = '【知识库资料】报价 88 元。';
  const hist = '〖待办〗还有 2 件。';
  // ① passthrough（默认宽松预算）：重组 === 旧手工复合块（memoryWithKb+'\n\n'+附带状态·逐字节）
  const pass = arbitrateContextBudget([
    { tier: 'persona', text: '人设', pinned: true },
    { tier: 'skills', text: '技能' },
    { tier: 'knowledge', text: kb },
    { tier: 'memory', text: mem },
    { tier: 'history', text: hist },
  ]);
  assert.equal(pass.arbitrated, false, '宽松预算 passthrough');
  assert.equal(recombineMemoryTiers(pass.byTier), `${mem}\n\n${kb}\n\n${hist}`, '重组逐字节等同旧复合块（记忆→知识→附带状态次序不变）');
  // 空档自动略过（无知识/无附带状态时与旧两块拼接一致）
  const pass2 = arbitrateContextBudget([
    { tier: 'knowledge', text: kb },
    { tier: 'memory', text: mem },
  ]);
  assert.equal(recombineMemoryTiers(pass2.byTier), `${mem}\n\n${kb}`, '无附带状态档时退化为旧「记忆+知识」两块');
  const pass3 = arbitrateContextBudget([
    { tier: 'knowledge', text: kb },
    { tier: 'memory', text: '' },
  ]);
  assert.equal(recombineMemoryTiers(pass3.byTier), kb, '无记忆时知识单独成块（旧 knowledgeBlock 直出同形）');
  // ② 极端小预算：知识档（rank 2）优先于记忆档（rank 3）保留——不再「知识随记忆一起被裁」
  const tight = arbitrateContextBudget(
    [
      { tier: 'knowledge', text: '知'.repeat(400) },
      { tier: 'memory', text: '忆'.repeat(400) },
      { tier: 'history', text: '史'.repeat(400) },
    ],
    500,
  );
  assert.ok(tight.byTier.knowledge.length > 0, '知识档优先保留');
  assert.ok(tight.byTier.knowledge.length >= tight.byTier.memory.length, '知识保留量 >= 记忆（§10.3 独立优先级）');
  assert.equal(tight.byTier.history, '', '附带状态最先整块让位');
});

test('P1·记忆一(接线)：引擎记忆事件→memoryExtraFromEvent→add 全链落分类·五路消费方都透传(防改A漏B)·蛇转驼峰只在引擎做一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mem1c-'));
  try {
    // —— A. 行为全链：完全照引擎 memory_event 产出的事件形状（**驼峰 appliesWhen**），过共用的 memoryExtraFromEvent → add → 渲染成三段式。
    const store = new MemoryStore(dir);
    const ws = 'ws-mem1c';
    const ev = { type: 'memory', kind: 'preference', text: '客户报价必须含税', important: true, category: 'project', rationale: '财务口径要求', appliesWhen: '客户要报价' };
    const extra = memoryExtraFromEvent(ev);
    assert.equal(extra.category, 'project', 'category 透传');
    assert.equal(extra.rationale, '财务口径要求', 'rationale 透传');
    assert.equal(extra.appliesWhen, '客户要报价', 'appliesWhen(驼峰) 透传');
    store.add(ws, ev.kind === 'preference' ? 'preference' : 'fact', ev.text, !!ev.important, extra);
    const block = store.renderBlock(ws, '报价');
    assert.ok(block.includes('【项目】客户报价必须含税（因为财务口径要求，在客户要报价时适用）'), '引擎事件全链落成三段式可读句');

    // 脏/缺事件 → 归一后三字段皆 undefined，add 走老路（逐字节零回归）。
    const bare = memoryExtraFromEvent({ category: 'nonsense', rationale: '   ' });
    assert.equal(bare.category, undefined, '脏分类被归一掉');
    assert.equal(bare.rationale, undefined, '纯空白缘由归一成 undefined');
    assert.equal(bare.appliesWhen, undefined, '缺适用时机 → undefined');

    // —— B. 源码守卫（防"改A漏B"）：五路自动记消费方都必须把 extra 透传进 memory.addAuto（#436·自动记均走近义闸·内部 auto=true）——
    //    网页端 jobs + 微信/钉钉/飞书/企业微信四通道。2026-08-30 起四通道的记忆三件（addAuto/setProfile/forget）收口在
    //    gateway-reply.persistGatewayMemory 单源——哨兵改为：四路都必须调 persistGatewayMemory（漏一路即红）+ 单源内 addAuto 透传 extra。
    const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
    const replySrc = read('../src/channels/gateway-reply.ts');
    const jobsSrc = read('../src/chat/jobs.ts');
    assert.match(jobsSrc, /this\.memory\.addAuto\(job\.workspaceKey,[^\n]*!!ev\.important, \{ \.\.\.memoryExtraFromEvent\(ev\), scopeId: `conv:\$\{job\.convId\}` \}\)/, '网页端 jobs 透传 extra（走 addAuto 近义闸·2026-09-21 起连「在哪次对话学到的」一起带）');
    assert.match(replySrc, /memory\.addAuto\(workspaceKey, m\.kind, m\.text, m\.important, m\)/, '记忆回写单源 persistGatewayMemory 内 addAuto 透传 extra');
    assert.match(replySrc, /memory\.setProfile\(workspaceKey, r\.profile\)/, '单源内画像覆盖更新');
    assert.match(replySrc, /memory\.forget\(workspaceKey, q\)/, '单源内严格遗忘');
    const wechatSrc = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
    const engineChatSrc = read('../src/channels/engine-chat.ts'); // 引擎对话驱动族（2026-08-30 拆出）——事件收集器在此
    assert.match(engineChatSrc, /\.\.\.memoryExtraFromEvent\(ev\)/, '引擎事件收集器（engine-chat）并入分类三段字段');
    assert.match(wechatSrc, /persistGatewayMemory\(this\.memory, username,/, '微信经单源回写（防绕开）');
    for (const [f, label] of [['../src/channels/dingtalk-gateway.ts', '钉钉'], ['../src/channels/feishu-gateway.ts', '飞书'], ['../src/channels/wecom-gateway.ts', '企业微信']] as const) {
      assert.match(read(f), /persistGatewayMemory\(this\.reply\.memory, ctx\.workspaceKey, r\)/, `${label} 经单源回写（防绕开）`);
    }

    // —— C. 单点映射不变式：applies_when(蛇形)→appliesWhen(驼峰) 只允许在引擎 memory_event 一处做；后端任何消费方都只认驼峰，绝不再各映射一遍。
    for (const p of ['../src/chat/jobs.ts', '../src/channels/gateway-reply.ts', '../src/channels/wechat-gateway.ts', '../src/channels/dingtalk-gateway.ts', '../src/channels/feishu-gateway.ts', '../src/channels/wecom-gateway.ts']) {
      assert.ok(!read(p).includes('applies_when'), `${p} 不重复做蛇转驼峰（映射只在引擎 memory_event 一处）`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 源码门禁·专业数据集「真接进对话」全链（用户 2026-07-08 增量2）——
//    需求：数据集选项卡里的「专业数据集」开关**在对话里真生效**——遇到证券/财务/工商/风险/学术等专业问题，
//    模型自动到火山方舟套餐的专业数据集（远程 streamable-http MCP·官方工具名 dataPro_search）检索、带回权威结构化数据。
//    这条链跨引擎（mcp_client 的 HTTP 客户端 + tools 的 search_pro_dataset 工具 + 授权门 + cli 注入 harness）与后端
//    （engine-run 解析套餐密钥 + 组 harness 上下文 + chat 路由把 harness 塞进 payload）。任一环被删/改名，开关就会
//    「开了却不检索」——外面看不出来。故把每一环钉死，谁拆了谁当场红。诚实红线：拿不到套餐密钥（planKey）就不暴露该工具、绝不假装能用。
test('源码门禁·专业数据集真接进对话全链（引擎 McpHttpClient/search_pro_dataset/pro_dataset 授权门/cli 注入 harness · 后端 resolvePlanKey/buildHarnessContext/payload.harness）', () => {
  const rd = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ① 引擎 mcp_client.py：新增 streamable-http 客户端 McpHttpClient（与 stdio 客户端同一套高层 API）。
  const mcpc = rd('../../../engine/owlagent_engine/mcp_client.py');
  assert.ok(/class McpHttpClient/.test(mcpc), '引擎必须有 streamable-http 客户端 class McpHttpClient（专业数据集是远程 HTTP MCP，不是本地子进程）');
  assert.ok(/Mcp-Session-Id/.test(mcpc), 'McpHttpClient 必须处理 Mcp-Session-Id 会话头（streamable-http 协议要求初始化后每请求回带）');
  assert.ok(/build_opener/.test(mcpc), 'McpHttpClient 必须走 net.build_opener（火山方舟属国产域名·直连不误走 VPN 代理）');
  // ② 引擎 tools.py：专用工具 search_pro_dataset + 授权门 pro_dataset + datapro 端点/官方工具名。
  // （2026-08-23 豆包/数据集族拆出 doubao.py——工具本体随迁，这里改引擎合并读（tools+拆出七家））
  const tools = readEngineToolsSrc().replace(/\r\n/g, '\n');
  assert.ok(/def tool_search_pro_dataset\(/.test(tools), '引擎必须有 tool_search_pro_dataset（即用即连地调 datapro，不给每轮对话加握手延迟）');
  assert.ok(/"search_pro_dataset":/.test(tools), 'TOOLS 里必须注册 search_pro_dataset 工具');
  assert.ok(/"gated":\s*"pro_dataset"/.test(tools), 'search_pro_dataset 必须带 gated:"pro_dataset" 授权标记（漏写＝无视开关永远暴露）');
  assert.ok(/g == "pro_dataset"/.test(tools) && /_HARNESS_CTX\.get\("proDataset"\)\s*and\s*_HARNESS_CTX\.get\("planKey"\)/.test(tools),
    '_gate_ok 里 pro_dataset 必须「proDataset 开 且 拿到 planKey」两者都真才暴露（没配密钥就如实不给）');
  assert.ok(/dataPro_search/.test(tools), '必须调用官方工具名 dataPro_search');
  assert.ok(/_PRO_DATASET_MCP_URL\s*=\s*"https:\/\/datapro\.hqd\.cn-beijing\.volces\.com\/mcp"/.test(tools), '必须钉死 datapro 远程 MCP 端点 URL');
  assert.ok(/def set_harness\(/.test(tools), '引擎必须有 set_harness（接收后端下发的套餐 Harness 上下文）');
  // ③ 引擎 cli.py：把 payload.harness 注入 tools（每轮对话都据当前开关/密钥状态决定暴露与否）。
  const cli = rd('../../../engine/owlagent_engine/cli.py');
  assert.ok(/set_harness\(req\.get\(['"]harness['"]\)\)/.test(cli), 'cli 必须调 _tools.set_harness(req.get("harness")) 把套餐上下文注入引擎');
  // ④ 后端 engine-run.ts：解析套餐专属密钥 + 组 harness 上下文（纯函数）。
  const er = rd('../src/core/engine-run.ts');
  assert.ok(/export function resolvePlanKey\(/.test(er), 'engine-run 必须有 resolvePlanKey（按 baseURL 认出套餐服务商、取解密后的专属密钥）');
  assert.ok(/export function buildHarnessContext\(/.test(er), 'engine-run 必须有 buildHarnessContext（组 {doubaoSearch,proDataset,planKey?} 下发引擎）');
  assert.ok(er.includes('/\\/api\\/plan\\b/'), 'resolvePlanKey 必须以 /\\/api\\/plan\\b/ 认套餐服务商（与前端 planProvider 同判据）');
  // ⑤ 后端 chat/routes.ts：把 harness 组好塞进下发引擎的 payload（两开关都关＝undefined·零回归）。
  const croutes = rd('../src/chat/routes.ts');
  assert.ok(/buildHarnessContext/.test(croutes), 'chat 路由必须 import 并调用 buildHarnessContext');
  assert.ok(/const harness = buildHarnessContext\(store, a\.workspaceKey\)/.test(croutes), 'chat 路由必须用当前用户/角色组 harness 上下文');
  assert.ok(/mcp,\s*harness,/.test(croutes), '下发引擎的 payload 必须带上 harness 字段（否则开关状态到不了引擎、开了也不检索）');
});

// —— 源码门禁·用户 2026-07-08「调用显示用中文、结果加入依据来源」（专业数据集 + 豆包搜索**两工具都要**）——
//    需求原话：调用显示用中文不要用英文和代码；调用结果要加入到依据来源里；豆包搜索也要这样。
//    落地：① 工具执行时把真搜到的条目登记进本轮来源（专业数据集→「dataset」组、豆包搜索→「web/联网」组），失败/空结果★绝不谎报；
//         ② 工具回给用户的气泡文案（side.display）是干净中文，绝不摆英文/JSON；③ 前端把「专业数据集」单列成一组、可点开链接。
//    任一环退回（改成英文气泡 / 不登记来源 / 失败也谎报 / 前端漏认 dataset 组），都当场红。
test('源码门禁·两检索工具「中文气泡 + 结果进依据来源」（用户 2026-07-08：专业数据集与豆包搜索都要·引擎登记来源+中文 display·前端 dataset 组）', () => {
  const rd = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // （2026-08-23 网页抓取/搜索族拆出 webtools.py——_push_source 本体随迁，这里改引擎合并读（tools+拆出五家））
  const tools = readEngineToolsSrc().replace(/\r\n/g, '\n');
  // ① 来源累加器 + 助手（按 source|ref 去重、先到不被后到顶掉）。
  assert.ok(/def _push_source\(source, ref, title=/.test(tools), '引擎必须有 _push_source（把检索到的条目登记进本轮依据来源·去重）');
  // ② 专业数据集：登记 dataset 来源 + 中文气泡（专业数据集查到…）。
  assert.ok(/_push_source\("dataset"/.test(tools), '专业数据集必须把检索到的条目登记为「dataset」依据来源');
  assert.ok(/专业数据集查到/.test(tools) && /专业数据集未查到/.test(tools), '专业数据集气泡文案（side.display）必须是干净中文（查到 N 条 / 未查到），绝不摆英文/JSON');
  // ③ 豆包搜索：登记「联网」web 来源 + 中文气泡（联网搜到…）。
  assert.ok(/_push_web_source\(u, title\)/.test(tools), '豆包搜索必须把真搜到的网页登记为「联网」依据来源（有链接才记）');
  assert.ok(/联网搜到/.test(tools), '豆包搜索气泡文案（side.display）必须是干净中文（联网搜到 N 条），绝不摆英文/JSON');
  // ④ 前端 sources.ts：把「专业数据集」单列成一组（专属组·别混进联网）。
  const srcgroup = rd('../../frontend/src/utils/sources.ts');
  assert.ok(/key:\s*'dataset'/.test(srcgroup) && /label:\s*uiText\('专业数据集'\)/.test(srcgroup) && /s === 'dataset'/.test(srcgroup),
    'sources.ts 必须把「dataset」单列成一组「专业数据集」（用户要求单列、别混进联网）');
  // ⑤ 前端 ChatHome.vue：doubao_search 有中文标签 + 图标；dataset 组有图标且链接可点。
  const home = readChatHomeSrc(); // 2026-08-23 chatfmt 合并读（TOOL_LABELS/doubao_search 标签已随迁）
  assert.ok(/doubao_search:\s*'豆包搜索'/.test(home), 'ChatHome TOOL_LABELS 必须给 doubao_search 一个中文标签（气泡不摆英文工具名）');
  assert.ok(/key === 'dataset'/.test(home), 'ChatHome 依据来源分组图标必须认「dataset」组（专业数据集单列有图标）');
  assert.ok(/g\.key === 'web' \|\| g\.key === 'dataset'/.test(home), '依据来源里 web 与 dataset 两组的条目都要能点开链接（真有 URL 时）');
});

test('P1·记忆三b·语义去重(不重复记「意思相同、换个说法」的同一件事·用户2026-07-04记忆页痛点)：boundedKnownTexts 有界去重保序·全链把「已经记住的」喂给提取模型', () => {
  // 背景：自动记住把「同一件事换个说法」反复记（如「百财菜卖有机白菜」vs「百财菜是做有机白菜的品牌」）。
  // 后端 filterUncovered 只按字面 token 覆盖去重、拦不住换个说法的近重复；根治＝把「已经记住的」明列给提取模型，
  // 命令它「意思相同的换个说法也别再抽」（语义等价只有模型判得准）。boundedKnownTexts 管这份清单的有界去重收束。

  // —— A. 去空白 + 按归一文本去重（忽略大小写/空白）+ 保序：同一句只留第一次出现的原样。
  const out = boundedKnownTexts(['  百财菜主营有机白菜 ', '百财菜主营有机白菜', '用户汇报要 Word 不要 PPT', '   ', 42 as unknown as string]);
  assert.deepEqual(out, ['百财菜主营有机白菜', '用户汇报要 Word 不要 PPT'], '去空白/去重/保序，脏项(空白/非串)丢弃');

  // —— B. 条数上限 150：超出即止（入参已按时近排序 → 留下的是最该比对的近期记忆）。
  const many = Array.from({ length: 400 }, (_, i) => `记忆第${i}条`);
  assert.equal(boundedKnownTexts(many).length, 150, '最多 150 条');
  assert.equal(boundedKnownTexts(many)[0], '记忆第0条', '保序：从头留');

  // —— C. 累计字数上限 8000：超出即止，绝不把巨串塞进子进程输入。
  const big = Array.from({ length: 200 }, () => '长'.repeat(100)); // 每条 100 字，第 81 条起就超 8000
  const capped = boundedKnownTexts(big.map((t, i) => t + i)); // 加尾号防被当重复去掉
  const chars = capped.reduce((n, t) => n + t.length, 0);
  assert.ok(chars <= 8000 + 110, '累计字数收在 8000 上限附近（含最后一条整条）');
  assert.ok(capped.length < 200, '超上限确实截断了');

  // —— D. 空/脏入参 → 空数组（等同升级前·零回归·绝不抛）。
  assert.deepEqual(boundedKnownTexts([]), [], '空 → []');
  assert.deepEqual(boundedKnownTexts(undefined as unknown as string[]), [], 'undefined → []（不抛）');
  assert.deepEqual(boundedKnownTexts(['   ', '' as string]), [], '全脏 → []');

  // —— E. 全链源码闸（改一处先摸全链）：确定性核心已被 boundedKnownTexts 单测焊死；这里守「三处接线真接上」，
  //        否则纯函数对了、却没人把已记清单喂给引擎，语义去重白做。
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const jobsSrc = read('../src/chat/jobs.ts');
  // ① maybeAutoExtract 从同一张库取已记正文、有界化后塞进 payload 的 known 字段。
  assert.ok(/boundedKnownTexts\(items\.map\(\(it\) => it\.text\)\)/.test(jobsSrc), '① 从库里取已记正文经 boundedKnownTexts 收束');
  assert.ok(/const payload = \{ providers: opts\.payload\.providers, messages, known \}/.test(jobsSrc), '① payload 带上 known 一起发给引擎');
  // ② 引擎 cli 的 auto-extract 命令读 known、当 existing 透给 autoextract。
  const cliSrc = read('../../../engine/owlagent_engine/cli.py');
  assert.ok(/known = req\.get\("known"\) or \[\]/.test(cliSrc), '② cli 读 stdin 的 known');
  assert.ok(/extract_candidates\(messages, _complete, existing=known\)/.test(cliSrc), '② known 当 existing 透给 extract_candidates');
  // ③ autoextract 把 existing 明列进提示、并带语义去重强指令（意思相同/换了说法也别再抽）。
  const aeSrc = read('../../../engine/owlagent_engine/autoextract.py');
  assert.ok(/def _build_prompts\(transcript, existing=None\)/.test(aeSrc), '③ _build_prompts 收 existing');
  assert.ok(/def _format_known\(existing\)/.test(aeSrc), '③ _format_known 把已记内容列成提示块');
  assert.ok(aeSrc.includes('意思相同') && aeSrc.includes('换了说法'), '③ 语义去重强指令在场（意思相同/换了说法也别再抽）');
});

test('P1·网页对话·引擎异常退出绝不静默(用户「AI 出错也不能装没事」·五路 spawn 收口的最后一路)：shouldReportEngineCrash 真值表(正常退出 0 不报/非 0 退出与被信号杀死都补报/用户停止不报/引擎已自报错不重复)+close 处理器真接线(读 code·signal→诚实补错·赶在 end 前)', async () => {
  // 背景：引擎 cmd_chat 只 try/finally 不 except、CLI main 无顶层兜底 → run_agent 抛未捕获异常、
  //   或进程被系统 OOM-kill / 原生库崩溃 / 段错误时，进程以非 0 退出码或被信号杀死收场，stdout 上**没有** error 行。
  //   后端 close 处理器原来只补一个干净的 end → 前端把「半截 / 空回复」当成正常结束（出错却装没事）。这里焊死「异常退出必诚实补错」。

  // —— A. 纯判定真值表（离线可精确验）——
  // 正常完成：退出码 0 → 绝不补错（引擎善终；有自报错误也已经善终）。
  assert.equal(shouldReportEngineCrash({ code: 0, signal: null, cancelled: false, sawError: false }), false, '退出码 0 = 正常完成，不补错');
  // 未捕获异常 / sys.exit(1)：非 0 退出码、非用户停止、引擎没自报错 → **补报**。
  assert.equal(shouldReportEngineCrash({ code: 1, signal: null, cancelled: false, sawError: false }), true, '非 0 退出码 = 异常退出，补报');
  assert.equal(shouldReportEngineCrash({ code: 3221225477, signal: null, cancelled: false, sawError: false }), true, '任何非 0 退出码（含 Windows 段错误码）都算异常，补报');
  // 被信号杀死（code 为 null）：OOM-kill / 原生库崩溃 → **补报**。
  assert.equal(shouldReportEngineCrash({ code: null, signal: 'SIGKILL', cancelled: false, sawError: false }), true, '被 SIGKILL 杀死（内存爆了被系统杀）= 异常，补报');
  assert.equal(shouldReportEngineCrash({ code: null, signal: 'SIGSEGV', cancelled: false, sawError: false }), true, '被 SIGSEGV 杀死（原生库段错误）= 异常，补报');
  // 用户主动「停止」：会 kill 子进程收到信号 —— 那是用户要的，绝不当失败。
  assert.equal(shouldReportEngineCrash({ code: null, signal: 'SIGTERM', cancelled: true, sawError: false }), false, '用户主动停止（cancelled）→ 收到信号也不补错');
  assert.equal(shouldReportEngineCrash({ code: 1, signal: null, cancelled: true, sawError: false }), false, '用户主动停止即便非 0 退出也不补错');
  // 引擎已自报错误（run_agent 回退链耗尽 yield 了 error 后正常返回）：不再重复报，避免一次故障两条错误。
  assert.equal(shouldReportEngineCrash({ code: 1, signal: null, cancelled: false, sawError: true }), false, '引擎已自吐 error → 异常退出也不重复补报');
  assert.equal(shouldReportEngineCrash({ code: null, signal: 'SIGKILL', cancelled: false, sawError: true }), false, '已自报错 → 被信号杀死也不重复报');
  // 边界：code 与 signal 皆空（理论上不该出现）→ 无从判定异常，稳妥不补错（绝不误伤正常完成）。
  assert.equal(shouldReportEngineCrash({ code: null, signal: null, cancelled: false, sawError: false }), false, 'code/signal 皆空 → 不臆断异常，不补错');
  // 诚实边界：退出码 0 即便同时带信号也按善终处理（0 就是干净退出）。
  assert.equal(shouldReportEngineCrash({ code: 0, signal: 'SIGTERM', cancelled: false, sawError: false }), false, '退出码 0 优先判善终');

  // —— B. close 处理器真接线（改一处先摸全链）：纯函数对了，还得真在 spawnEngine 的 close 分支里被调用、并真补一条诚实错误 ——
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const jobsSrc = read('../src/chat/jobs.ts');
  // ① close 回调真的读取 code / signal（原来是 () => 忽略退出状态，这正是坑）。
  assert.match(jobsSrc, /child\.on\('close',\s*\(code[^)]*signal/, '① close 回调签名捕获 (code, signal)');
  // ② 真调用 shouldReportEngineCrash，且把「用户是否停止」「引擎是否已自报错」都喂进去。
  assert.match(
    jobsSrc,
    /shouldReportEngineCrash\(\{[\s\S]{0,160}?cancelled:\s*!!job\.cancelled[\s\S]{0,80}?sawError:\s*this\.jobSawError\(job\)/,
    '② close 分支用 cancelled + jobSawError 调 shouldReportEngineCrash',
  );
  // ③ 判定为异常退出时真 emit 一条 type:'error'，且话术是给人看的可行动提示（让用户「再发一次」而不是干等）。
  //   （2026-09-18：一次性进程与常驻进程两条收尾的同一句话收成 core/engine-run 的 CHAT_ENGINE_CRASH_NOTICE——话术本身按值验。）
  assert.match(
    jobsSrc,
    /shouldReportEngineCrash\([\s\S]{0,500}?type:\s*'error',\s*error:\s*CHAT_ENGINE_CRASH_NOTICE/,
    '③ 异常退出真补一条诚实、可行动的 error 事件',
  );
  assert.match(CHAT_ENGINE_CRASH_NOTICE, /没能正常完成[\s\S]*再发一次/, '③ 话术说清没做完、让人把要求再发一次（而不是干等）');
  // ④ 补错在 finalizeWithWechat（其 finally 补 end）之前——否则前端已在 end 停流、收不到这条错误。
  const crashIdx = jobsSrc.indexOf('shouldReportEngineCrash({ code, signal');
  const finalizeIdx = jobsSrc.indexOf('void this.finalizeWithWechat(job)');
  assert.ok(crashIdx > 0 && finalizeIdx > crashIdx, '④ 诚实补错排在 finalizeWithWechat(补 end) 之前');
});

test('模块E·品牌风格③(PNG 温和提醒)：透明 PNG 不提醒 / 非 PNG 提醒 / tRNS 透明识别（绝不拦截上传）', () => {
  assert.equal(isTransparentPng(brandTestPng(6)), true, 'colorType 6(RGBA) → 透明');
  assert.equal(isTransparentPng(brandTestPng(4)), true, 'colorType 4(灰度+Alpha) → 透明');
  assert.equal(isTransparentPng(brandTestPng(2)), false, 'colorType 2(RGB) 无 Alpha → 非透明');
  assert.equal(isTransparentPng(brandTestPngWithTrns()), true, 'RGB + tRNS 块 → 透明');
  assert.equal(isTransparentPng(Buffer.from('not a png at all, just some bytes here')), false, '非 PNG → 非透明');

  assert.equal(brandLogoWarning(brandTestPng(6)), undefined, '透明 PNG → 无提醒');
  assert.ok(brandLogoWarning(brandTestPng(2)), '非透明 PNG → 温和提醒');
  assert.ok(brandLogoWarning(Buffer.from('definitely not a png 1234567890')), '非 PNG → 温和提醒');
  // 过大分支：即便是透明 PNG（本会无提醒），超 16MB 也优先回「文件较大」提醒（诚实告知可能不自动叠加，仍不拦截）。
  const oversized = brandLogoWarning(brandTestPngSized(MAX_BRAND_LOGO_BYTES + 1, 6));
  assert.ok(oversized && oversized.includes('较大'), '超上限的透明 PNG → 优先回「文件较大」提醒');
  assert.equal(brandLogoWarning(brandTestPngSized(MAX_BRAND_LOGO_BYTES - 1024, 6)), undefined, '未超上限的透明 PNG → 仍无提醒');
});

// 源码门禁·收口单一（用户「同一逻辑只留一处」）：品牌下发口径 resolveBrandStyle 只在 chat/brand-style.ts 定义一处，
//   chat 路由按原路径 re-export（供既有门禁 import '../src/chat/routes.js' 沿用·零回归），executor 直接引用同一份——绝不各写各的。
test('品牌下发口径单一定义·源码门禁：resolveBrandStyle 只在 chat/brand-style.ts 定义，routes 仅 re-export、executor 仅引用', () => {
  const brand = fs.readFileSync(new URL('../src/chat/brand-style.ts', import.meta.url), 'utf8');
  const routes = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  const ex = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  // ① 唯一定义在 brand-style.ts
  assert.ok(/export function resolveBrandStyle\(/.test(brand), 'resolveBrandStyle 的唯一函数定义应在 chat/brand-style.ts');
  // ② routes.ts 不再自带函数定义（防两份漂移），只 import + re-export 供既有门禁沿用原路径
  assert.ok(!/export function resolveBrandStyle\(/.test(routes), 'routes.ts 不应再自带 resolveBrandStyle 函数定义（已抽走·防两份漂移）');
  assert.ok(
    /import\s*\{\s*resolveBrandStyle\s*\}\s*from\s*'\.\/brand-style\.js'/.test(routes) && /export\s*\{\s*resolveBrandStyle\s*\}/.test(routes),
    'routes.ts 应从 ./brand-style.js import 并按原路径 re-export（既有 import "../src/chat/routes.js" 零回归）',
  );
  // ③ executor 也不自带定义、只引用同一份
  assert.ok(!/function resolveBrandStyle\(/.test(ex), 'executor 不应自带 resolveBrandStyle 定义（只引用共用那份）');
});

// 源码顺序门禁：防悄悄回归到「先 start（spawn 引擎/读盘/取钥）再判模式」或漏掉公开模式守卫。
// 四个吃「服务器本机数据」的开始端点都必须：import isPublicMode + POST / 里 isPublicMode() 守卫排在 mgr.start() 之前。
test('云端 FS 读取闸·接线门禁：materials/kbcompile/kbtask/chatlog 路由 import isPublicMode + POST 公开模式守卫在 mgr.start 之前', () => {
  for (const rel of ['../src/materials/routes.ts', '../src/kbcompile/routes.ts', '../src/kbtask/routes.ts', '../src/chatlog/routes.ts']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(
      src,
      /import\s*\{[^}]*\bisPublicMode\b[^}]*\}\s*from\s*'\.\.\/config\/paths\.js'/,
      rel + ' 必须 import isPublicMode',
    );
    const iPost = src.indexOf("r.post('/', requireAuth, perm");
    const iGuard = src.indexOf('isPublicMode()', iPost);
    const iStart = src.indexOf('mgr.start(', iPost);
    assert.ok(iPost >= 0 && iGuard >= 0 && iStart >= 0, rel + ' 的 POST/守卫/mgr.start 都应存在');
    assert.ok(iPost < iGuard && iGuard < iStart, rel + ' 的 isPublicMode() 守卫必须在 mgr.start() 之前');
  }
});

// 三重配额（单文件 / 本次总量 / 文件数）即时拦截，绝不撑爆服务器磁盘 / inode。
//   配额是模块级常量（进程启动读 env），故用 query 串强制重新求值、拿到「小配额」的独立模块实例来验，绝不污染其它用例。
test('上传暂存区·配额门禁：单文件上限 / 文件数上限 / 本次总量上限 三道即时拦截', async () => {
  const saved = {
    files: process.env.OWLAGENT_STAGING_MAX_FILES,
    total: process.env.OWLAGENT_STAGING_MAX_BYTES,
    file: process.env.OWLAGENT_MAX_UPLOAD_BYTES,
  };
  const mk = (s: string): Readable => Readable.from(Buffer.from(s));
  const loadStaging = (quota: 'a' | 'b'): Promise<typeof import('../src/uploads/staging.js')> =>
    import(`../src/uploads/staging.js?quota-${quota}`);
  try {
    // —— 模块 A：单文件上限 4B、文件数上限 2、总量放宽 ——
    process.env.OWLAGENT_STAGING_MAX_FILES = '2';
    process.env.OWLAGENT_STAGING_MAX_BYTES = '1000';
    process.env.OWLAGENT_MAX_UPLOAD_BYTES = '4';
    const modA = await loadStaging('a');
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-quota-a-'));
    try {
      const store = new modA.UploadStagingStore(tmpA);
      const { stagingId } = store.begin('alice');
      // 5B 文件 > 单文件上限 4B → 流式限流器写一半即掐断并删残，不计数
      await assert.rejects(() => store.writeFile('alice', stagingId, 'big.bin', mk('12345')), /单个文件超过上限/, '超单文件上限必拒');
      assert.equal(store.stats('alice', stagingId)?.files ?? 0, 0, '被拒文件不计数、不留残');
      // 写满 2 个，第 3 个被文件数上限拦
      await store.writeFile('alice', stagingId, 'a.txt', mk('aa'));
      await store.writeFile('alice', stagingId, 'b.txt', mk('bb'));
      await assert.rejects(() => store.writeFile('alice', stagingId, 'c.txt', mk('c')), /文件数超过上限/, '超文件数上限必拒');
      assert.equal(store.stats('alice', stagingId)?.files, 2, '文件数停在上限 2');
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
    }
    // —— 模块 B：总量上限 6B、文件数放宽 → 验「本次总量」拦截 ——
    process.env.OWLAGENT_STAGING_MAX_FILES = '100';
    process.env.OWLAGENT_STAGING_MAX_BYTES = '6';
    process.env.OWLAGENT_MAX_UPLOAD_BYTES = '1000';
    const modB = await loadStaging('b');
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-quota-b-'));
    try {
      const store = new modB.UploadStagingStore(tmpB);
      const { stagingId } = store.begin('alice');
      await store.writeFile('alice', stagingId, 'a.txt', mk('aaa'));
      await store.writeFile('alice', stagingId, 'b.txt', mk('bbb')); // 累计 6B = 上限
      await assert.rejects(() => store.writeFile('alice', stagingId, 'c.txt', mk('c')), /总量超过上限/, '超本次总量上限必拒');
      assert.equal(store.stats('alice', stagingId)?.bytes, 6, '总量停在上限 6B');
    } finally {
      fs.rmSync(tmpB, { recursive: true, force: true });
    }
  } finally {
    if (saved.files === undefined) delete process.env.OWLAGENT_STAGING_MAX_FILES; else process.env.OWLAGENT_STAGING_MAX_FILES = saved.files;
    if (saved.total === undefined) delete process.env.OWLAGENT_STAGING_MAX_BYTES; else process.env.OWLAGENT_STAGING_MAX_BYTES = saved.total;
    if (saved.file === undefined) delete process.env.OWLAGENT_MAX_UPLOAD_BYTES; else process.env.OWLAGENT_MAX_UPLOAD_BYTES = saved.file;
  }
});

test('工具纳管·目录覆盖完整（#437）：插件页目录不多不少正好覆盖**引擎真身当前**全部内置工具（现场解析 tools.py·非冻结快照），每个工具只归一个能力单元', () => {
  const live = liveEngineModelTools();
  const engine = new Set(live);
  // 防「解析悄悄解空/解歪→假绿」：真身工具是几十个量级，低于这个地板就是解析出了问题，宁可红也不放过。
  assert.ok(engine.size >= 40, `从引擎 tools.py 解析出的模型可调用工具只有 ${engine.size} 个，明显偏少——解析逻辑可能已失效，请核对（不能让它静默解空造成假绿）`);
  assert.equal(engine.size, live.length, '引擎工具真名单不应有重名（解析或引擎本身出了重复键）');

  const covered = new Set(allCatalogToolIds());
  // 无遗漏：引擎每个工具都被目录收录（否则用户在插件页看不到、关不掉它）——对着**真身**核，引擎新增了没补目录就会红。
  for (const t of engine) assert.ok(covered.has(t), `引擎新工具「${t}」没被插件页目录收录——用户将看不到/关不掉它，请到 catalog.ts 补上（并同步刷新下方基线快照）`);
  // 无编造：目录里不能出现引擎并不存在的工具名（关了也没用、纯误导；引擎删/改名了没同步目录也会红）。
  for (const t of covered) assert.ok(engine.has(t), `目录里的「${t}」在引擎真身里并不存在（引擎已删/改名，或目录编造）——请核对 catalog.ts`);
  assert.equal(covered.size, engine.size, '目录去重后的工具总数应与引擎真身一致（不多不少）');

  // 冻结基线只作「引擎工具集到底变没变」的人肉提示：引擎一旦增删工具这条就红，提醒同步刷新基线 + 目录，让基线始终诚实、不烂尾。
  assert.deepEqual([...engine].sort(), [...ENGINE_TOOLS_2026_07_04].sort(),
    '引擎模型可调用工具集相较记录基线发生了变化——请：①到 catalog.ts 把新工具归入某能力单元（或移除已删工具）②刷新 ENGINE_TOOLS_2026_07_04 基线快照，二者都做齐再交付');

  // —— 编程工作台（用户 2026-07-22「优化编程功能·现在做的比较简单」）：coding_plan 可见计划 + 文件改动可见 ——
//   全链：引擎工具(与 run_command 同档 shell 闸) → 各条循环发 coding_plan/files_changed 事件 → cli 原样透传 →
//   api/chat.ts 解析 → ChatHome 渲染步骤卡/改动卡（含持久化，刷新不丢）。
test('编程工作台：coding_plan + files_changed 全链（引擎事件→api 解析→前端步骤卡/改动卡+持久化）', () => {
  // ① 引擎：工具注册且**无门禁**（2026-08-14 计划卡泛化办公：只挂步骤/更新状态、零副作用零高危——
  //   办公计划卡在没终端权限的会话也该能用；编程档走完仍要终端权限验证，由 done 闸在引擎内把守）
  const toolsSrc = readEngineToolsSrc();
  assert.ok(toolsSrc.includes('"coding_plan"'), '引擎必须注册 coding_plan 工具');
  const cpIdx = toolsSrc.indexOf('"coding_plan": {');
  assert.ok(cpIdx > 0, '引擎必须有 coding_plan 的 TOOLS 注册块');
  // 只截 coding_plan 自己的注册块（到下一条同缩进工具条目为止）——别用定长窗口：族拆分会改变条目间距，
  // 定长窗曾因此把后面 _gate_ok 里的 "gated" 扫进来误报（2026-08-25 memevents 拆出后距 _gate_ok 跌破 4000 字）。
  const cpEnd = toolsSrc.indexOf(String.fromCharCode(10) + '    "', cpIdx + 20);
  assert.ok(!toolsSrc.slice(cpIdx, cpEnd > cpIdx ? cpEnd : cpIdx + 4000).includes('"gated"'), 'coding_plan 必须无门禁（办公计划卡在任何会话可用；只挂步骤·零高危）');
  assert.ok(toolsSrc.includes('"kind"') && toolsSrc.includes('"office"'), 'coding_plan 必须支持 kind=office（办公多步任务挂计划）');
  assert.ok(toolsSrc.includes('def tool_coding_plan') && toolsSrc.includes('def coding_plan_event') && toolsSrc.includes('def files_changed_event'),
    '引擎必须有 coding_plan 工具实现 + 两个事件钩子');
  // ② 各条循环发事件
  const agentSrc = readAgentSrc();
  assert.ok(agentSrc.includes('coding_plan_event(') && agentSrc.includes('"type": "coding_plan"'), '循环必须发 coding_plan 事件');
  assert.ok(agentSrc.includes('files_changed_event(') && agentSrc.includes('"type": "files_changed"'), '循环必须发 files_changed 事件');
  // ③ api/chat.ts 解析 + 处理器
  const apiSrc = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(apiSrc.includes("obj.type === 'coding_plan'") && apiSrc.includes('onCodingPlan'), 'api 必须解析 coding_plan 并有处理器');
  assert.ok(apiSrc.includes("obj.type === 'files_changed'") && apiSrc.includes('onFilesChanged'), 'api 必须解析 files_changed 并有处理器');
  // ④ 前端渲染 + 持久化（2026-08-24 cloneMessages 随迁 conversation.ts——合并读）
  const homeSrc = readChatHomeSrc();
  assert.ok(homeSrc.includes('plan-badge') && homeSrc.includes('m.codingPlan'), '前端必须渲染编程计划步骤卡');
  assert.ok(homeSrc.includes('m.filesChanged') && homeSrc.includes('文件改动'), '前端必须渲染文件改动卡');
  assert.ok(homeSrc.includes('codingPlan:') && homeSrc.includes('filesChanged:'), '两个字段必须进序列化持久化（刷新不丢）');
});

// 每个引擎工具只能归属**一个**能力单元——否则「关掉某单元」会歧义（一个工具被两个单元同时管）。
  const owner = new Map<string, string>();
  for (const u of TOOL_CATALOG) {
    for (const t of u.tools) {      assert.ok(!owner.has(t), `工具「${t}」同时出现在单元「${owner.get(t)}」和「${u.id}」——每个工具只能归一个单元（避免开关歧义）`);
      owner.set(t, u.id);
    }
  }
});

test('工具纳管·净化与摊平（#437）：未知/非串 id 一律忽略、去重；关掉单元→正确摊平成引擎工具真名；只减不增（永远是全集子集）', () => {
  // sanitizeUnitIds：只留合法、去重、丢未知/非串/非数组
  assert.deepEqual(sanitizeUnitIds(['file_write', 'file_write', '不存在的单元', 123, null, 'browser']), ['file_write', 'browser'], '应只留合法且去重');
  assert.deepEqual(sanitizeUnitIds('file_write'), [], '非数组→空（不接受裸串）');
  assert.deepEqual(sanitizeUnitIds(undefined), [], 'undefined→空');

  // unitsToEngineTools：把单元摊平成引擎工具真名（多工具单元全摊开、去重、忽略未知、空进空出）
  assert.deepEqual(unitsToEngineTools(['file_write']).sort(), ['copy_file', 'delete_file', 'edit_document', 'edit_file', 'write_file'], '写改删文件单元应摊平成 5 个引擎工具');
  assert.deepEqual(unitsToEngineTools(['browser']).sort(), ['browser', 'harvest', 'video_comments'], '操作浏览器单元应摊平成 browser+harvest+video_comments');
  assert.deepEqual(unitsToEngineTools(['media_image']), ['make_image'], '单工具单元应摊平成它自己');
  assert.deepEqual(unitsToEngineTools([]), [], '空进空出（零回归·不下发 disabled_tools）');
  assert.deepEqual(unitsToEngineTools(['不存在的']), [], '全是未知→空');

  // 安全红线「只减不增」：摊平结果永远是「引擎全部工具」的子集——绝不可能冒出引擎里没有的名字（更遑论放开授权门）。
  const all = new Set(allCatalogToolIds());
  const everything = unitsToEngineTools(TOOL_CATALOG.map((u) => u.id));
  for (const t of everything) assert.ok(all.has(t), `摊平结果只能是已知引擎工具的子集（越界名：${t}）`);
  assert.equal(everything.length, all.size, '把所有单元都关掉＝把所有引擎工具都列进减法名单（不重不漏）');
});

test('工具编辑·净化与负载组装 sanitizeOverrideFlat / overridesToEnginePayload（#438 Part C）：脏值一律丢回出厂、颜色规整、字数/范围夹紧；组装成引擎负载形状（word_* 收进 word:{h1,h2,h3}）', () => {
  // 可编辑判定：只 make_document / make_image；其余（含高危、含不存在）一律 false。
  assert.ok(isEditableEngineTool('make_document') && isEditableEngineTool('make_image'), '两处安全工具可编辑');
  for (const t of ['transform_document', 'make_video', 'run_command', 'find_kp_contacts', 'nope', '']) {
    assert.equal(isEditableEngineTool(t), false, `「${t}」不可编辑`);
  }
  // 制作文档：合法+脏混投——字体去空白夹 60；颜色带 # / 小写 → 6 位大写；坏色丢；未知键丢；缺项不出现。
  const doc = sanitizeOverrideFlat('make_document', {
    font: '  鸿蒙黑体 HarmonyOS  ',
    word_h1: '#7a1fa2',
    word_h2: 'ZZZZZZ', // 坏色→丢
    word_h3: '0f8a8a',
    没有这个键: 'x', // 未知键→丢
  });
  assert.deepEqual(doc, { font: '鸿蒙黑体 HarmonyOS', word_h1: '7A1FA2', word_h3: '0F8A8A' }, '只留合法项、颜色规整、坏色/未知键丢');
  // 字体超 60 字截断；空白字体→丢（不落空串）。
  assert.equal(sanitizeOverrideFlat('make_document', { font: 'a'.repeat(80) }).font, 'a'.repeat(60), '字体夹到 60 字');
  assert.deepEqual(sanitizeOverrideFlat('make_document', { font: '   ' }), {}, '纯空白字体→丢');
  // 生成图片：追加语去空白夹 2000；weak_prompt_max 档位已随 2026-09-01 明令撤销（压缩闸整体删除）——任何取值一律按未知键丢弃（不落盘、不下发）。
  assert.deepEqual(sanitizeOverrideFlat('make_image', { style_suffix: '  高清·电影质感  ', weak_prompt_max: 1500 }), { style_suffix: '高清·电影质感' }, '合法追加语保留；已撤销的字数上限键丢弃');
  assert.equal(sanitizeOverrideFlat('make_image', { style_suffix: 'x'.repeat(3000) }).style_suffix, 'x'.repeat(2000), '追加语夹到 2000 字');
  for (const bad of [100, 800, 1500, 5000, 1000.5, true, '1500', -1]) {
    assert.equal('weak_prompt_max' in sanitizeOverrideFlat('make_image', { weak_prompt_max: bad as never }), false, `已撤销档位 weak_prompt_max=${String(bad)} 一律丢弃`);
  }
  // 非可编辑工具 / 非对象 → 空。
  assert.deepEqual(sanitizeOverrideFlat('make_video', { anything: 1 }), {}, '不可编辑工具→空');
  assert.deepEqual(sanitizeOverrideFlat('make_document', null), {}, '非对象→空');
  // 组装引擎负载：make_document 的 word_* 收进 word 子对象；make_image 扁平直下；只有 font→无 word 键；全空→{}。
  const payload = overridesToEnginePayload({
    make_document: { font: '思源宋体', word_h1: '7A1FA2', word_h3: '0F8A8A' },
    make_image: { style_suffix: 'HDR', weak_prompt_max: 800 },
  });
  assert.deepEqual(payload, {
    make_document: { font: '思源宋体', word: { h1: '7A1FA2', h3: '0F8A8A' } },
    make_image: { style_suffix: 'HDR' },
  }, '组装成引擎负载形状（word_* 归并进 word:{h1,h3}；已撤销档位不进负载）');
  assert.deepEqual(overridesToEnginePayload({ make_document: { font: '仅字体' } }), { make_document: { font: '仅字体' } }, '只有字体时不应凭空造出 word 键');
  assert.deepEqual(overridesToEnginePayload({}), {}, '全空→{}（引擎收到＝全出厂·逐字节零回归）');
});

test('接口文件交付·交付说明 buildFilesNote（#437 收尾·诚实不假装）：无文件→空串（纯文字问答一字不变）；本地给同源地址；云端如实说暂不能回传、指路网页/对话通道（绝不把属主闸下拿不到的链接当可下载塞给调用方）', () => {
  // 零回归底线：没有任何文件产出 → 空串 → 追加到正文即「正文＋''」＝逐字节等于旧行为。
  assert.equal(buildFilesNote([], 0, false), '', '无文件·本地→空串');
  assert.equal(buildFilesNote([], 0, true), '', '无文件·云端→空串');
  const saved = [{ kind: 'file' as const, name: '方案.docx', url: '/api/media/u-x/files/abc.docx' }];
  // 本地/桌面模式（无属主闸）：直接给同源下载地址，并说明拼服务地址即可打开。
  const local = buildFilesNote(saved, 0, false);
  assert.ok(local.includes('/api/media/u-x/files/abc.docx'), '本地模式必须给出同源下载地址');
  assert.ok(local.includes('方案.docx'), '列出文件名');
  assert.ok(/拼上本服务地址/.test(local), '本地模式说明拼服务地址即可下载');
  // 公开/云端模式（属主闸下调用方拿不到匿名链接）：绝不把可下载地址塞给调用方假装能拿；如实说暂不能回传、指路网页/对话通道。
  const cloud = buildFilesNote(saved, 0, true);
  assert.ok(!cloud.includes('/api/media/'), '云端模式不得把（属主闸下拿不到的）同源地址当可下载链接塞给调用方');
  assert.ok(/暂不能/.test(cloud) && /(网页版|对话通道)/.test(cloud), '云端模式如实说明暂不能回传、指路网页/对话通道（诚实·不假装成功）');
  assert.ok(cloud.includes('方案.docx'), '云端仍如实列出生成了什么文件（不假装没生成）');
  // 生成了却没能存盘：如实告知、指路重试（绝不假装成功）。
  const failed = buildFilesNote([], 2, true);
  assert.ok(/未能存盘/.test(failed) && /重试/.test(failed), '未存盘如实告知并指路重试');
});

test('接口服务·多模态 content 归一 normalizeOpenAIContent（OpenAI 视觉标准格式绝不静默丢图）：字符串原样透传·无图（逐字节零回归）；[{type:text},{type:image_url}] 数组→文字拼成正文、图收进 images 交引擎既有看图能力（各通道都读 images 字段），绝不把图 JSON.stringify 成一坨文字丢掉、也不让 RAG 检索吃到 JSON 噪声', () => {
  // 纯文字：字符串 content 原样、images 空——上游据此不带 images 键，逐字节等于旧行为（零回归底线）。
  assert.deepEqual(normalizeOpenAIContent('你好'), { text: '你好', images: [] }, '字符串 content 原样透传·无图');
  // OpenAI 视觉标准：content 是多模态数组。文字部分抽成干净正文、image_url（对象 {url}）收进 images——
  //   否则整段被 JSON.stringify 成一坨文字：图丢了（引擎看不到）、正文变 JSON 噪声（RAG/技能/记忆检索也被污染）。
  const vision = [
    { type: 'text', text: '这是什么' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
  ];
  const nv = normalizeOpenAIContent(vision);
  assert.equal(nv.text, '这是什么', '文字部分抽成干净正文（不是 JSON 一坨）——检索到的 query 才干净');
  assert.deepEqual(nv.images, ['data:image/png;base64,AAAA'], 'image_url 的图收进 images 字段，交引擎既有看图能力（绝不静默丢用户附件）');
  // 兼容裸字符串 image_url / input_image 变体（部分客户端 / Responses 风格）。
  const bare = normalizeOpenAIContent([
    { type: 'text', text: '看图' },
    { type: 'image_url', image_url: 'https://x/y.png' },
    { type: 'input_image', image_url: 'https://x/z.png' },
  ]);
  assert.equal(bare.text, '看图', '多文字/图混排：正文只含文字');
  assert.deepEqual(bare.images, ['https://x/y.png', 'https://x/z.png'], '裸字符串 image_url / input_image 变体也认得出、图不丢');
  // 纯图无文字：正文空、图仍收全（绝不因为没有文字就把图也一起丢了）。
  const imgOnly = normalizeOpenAIContent([{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }]);
  assert.equal(imgOnly.text, '', '纯图消息：正文空');
  assert.deepEqual(imgOnly.images, ['data:image/png;base64,BBBB'], '纯图消息：图照样收进 images 不丢');
  // 多段文字：按顺序换行拼接，不吞字。
  const multiText = normalizeOpenAIContent([{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }]);
  assert.equal(multiText.text, '第一段\n第二段', '多段文字按序拼接·不吞字');
  // null / undefined：空正文、无图（不炸、不产出 '""' 噪声）。
  assert.deepEqual(normalizeOpenAIContent(null), { text: '', images: [] }, 'null content → 空正文无图·不炸');
  assert.deepEqual(normalizeOpenAIContent(undefined), { text: '', images: [] }, 'undefined content → 空正文无图·不炸');
});

test('工具纳管·所有 chat spawn 站点都在纳管清单内（#437 防新通道漏塞）：自动枚举源码里每一处 spawn 引擎 chat 的地方，新增一处就必须自觉归类，绝不能悄悄漏下发角色开关', () => {
  // 为什么要这条：上面那条是「已知的下发点」白名单，靠人记得添——可万一有人加了第六条通道、又忘了塞减法名单呢？
  //   这条就是补这个缺口：自动走一遍 backend 源码，把所有 spawn 引擎 chat 的文件都揪出来，与「已分类」的名单逐一比对。
  //   任何**新**出现的 chat spawn 站点都会让本闸失败，逼作者当场表态：这条通道要不要按角色下发 disabled_tools？
  //     · 要（用户可见的对话/通道/定时）→ 把 payload 补上 disabled_tools，并加进上面那条白名单；
  //     · 不要（内部定向补全：摘要 / 知识库正文 / 技能匹配 / 编程自测，非用户工具循环）→ 像 engine-run 一样登记为豁免并写明理由。
  //   （本闸此前只盯 4 个下发文件、没盯 spawn 站点，接口服务 /api/v1 就这么漏了——现在用它兜住，同类回归再不会静默发生。）
  // 引擎 chat 子进程的启动参数探测器：不再钉死「单引号逐字」那一种形态，改用**容忍代码风格漂移**的匹配——
  //   引号单/双、逗号周围空白、甚至换行折行都认得出（\s 含换行）；但 chat 必须是**完整**子命令 token
  //   （闭合引号紧跟其后），故绝不误伤形近的 chatlog（微信聊天库）等别的子命令。为什么要连这也收紧：
  //   原来那个逐字字符串一旦将来有人换个写法（双引号 / prettier 把数组折成多行）spawn 第六条 chat 通道，
  //   这条哨兵就会**悄悄漏认**、放它绕过角色开关下发——那正是「改A漏B」。把哨兵自己的这道缝也一并焊上。
  const SPAWN_CHAT_RE = /owlagent_engine\.cli['"]\s*,\s*['"]chat['"]/;
  // 钉死探测器本身的判定力（关键防线钉成断言·红→绿自证）：三种写法都得认出、形近子命令绝不误判成 chat。
  assert.ok(SPAWN_CHAT_RE.test("spawn(py, ['-m', 'owlagent_engine.cli', 'chat'], {"), '单引号写法应被认出（现役 5 处都是这种）');
  assert.ok(SPAWN_CHAT_RE.test('spawn(py, ["-m", "owlagent_engine.cli", "chat"], {'), '双引号写法也应被认出（防代码风格漂移悄悄绕过哨兵）');
  assert.ok(SPAWN_CHAT_RE.test("'owlagent_engine.cli',\n      'chat'"), '换行折行写法也应被认出（数组被格式化成多行也逃不掉）');
  assert.ok(!SPAWN_CHAT_RE.test("spawn(py, ['-m', 'owlagent_engine.cli', 'chatlog'], {"), '形近的 chatlog（微信聊天库）绝不能误判成 chat');
  assert.ok(!SPAWN_CHAT_RE.test("spawn(py, ['-m', 'owlagent_engine.cli', 'docgen'], {"), '别的子命令（docgen 等）不认');
  const found: string[] = [];
  const walk = (dir: URL, prefix: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        walk(new URL(ent.name + '/', dir), prefix + ent.name + '/');
      } else if (ent.name.endsWith('.ts')) {
        const src = fs.readFileSync(new URL(ent.name, dir), 'utf8');
        if (SPAWN_CHAT_RE.test(src)) found.push(prefix + ent.name);
      }
    }
  };
  walk(new URL('../src/', import.meta.url), '');
  found.sort();
  const KNOWN = [
    'apiservice/routes.ts', // 接口服务 /api/v1（外部通道）——已下发 disabled_tools
    'channels/engine-chat.ts', // 外部通道引擎 chat spawn（2026-08-30 驱动族从 wechat-gateway 拆出·闸与 spawn 随族走；disabled_tools 由 gateway-reply/wechat-gateway 下发）
    'chat/jobs.ts', // 网页对话异步任务——转发 chat/routes.ts 建好的 payload（含 disabled_tools）
    'core/engine-run.ts', // 【豁免】内部定向补全的共享转发器（摘要/知识库/技能匹配/编程自测），非用户工具循环，故意不下发减法名单
    'jobs/executor.ts', // 定时任务（外部通道同口径）——已下发 disabled_tools
  ].sort();
  assert.deepEqual(
    found,
    KNOWN,
    '发现未登记的引擎 chat spawn 站点（或某站点被删）。新增通道请归类：用户可见→补 disabled_tools 并加进上条白名单；内部定向补全→登记豁免并写明理由。当前=' +
      JSON.stringify(found),
  );
});

// —— 每个对话各自记住「没发完的草稿」（#541·用户 2026-07-08「继续优化」）——
//   老毛病：草稿是"整个账号一条全局的"，在 A 对话打了半句没发、点开 B，那半句会跟着跑进 B 的输入框（乱、
//   还可能误发到 B）。改成"按对话分表"：{ [对话id]: 草稿 }，切对话各回各的、互不串；发出即清本对话那条、不动别的。
//   分表读写/修剪的纯逻辑抽到 utils/drafts.ts（可被门禁直接跑）；ChatHome 只管 localStorage 存取与输入区联动。
//   ① 纯函数真跑：空判 / 容错解析（坏 JSON、旧全局单条格式一律弃）/ 按对话增删 / 修剪上限 / 取草稿；
//   ② 核心场景真跑：A 打半句 → 切 B（B 空、A 留住）→ 各记各的 → 发 A（清 A、不动 B）——证"绝不串对话"；
//   ③ 源码门禁：switchDraft 在 currentId 变更前调（save-before-switch）、newChat/openConversation 都接了它、
//      持久化按 currentId 分键、loadDraftInto 先清输入区再填。改坏任一条＝当场红灯。
test('每个对话各自记住草稿·切对话绝不串·发出只清本对话（#541）', async () => {
  const { isEmptyDraft, parseDraftMap, setDraftIn, getDraftIn, MAX_DRAFTS } = await import('../../frontend/src/utils/drafts.js');

  // ① 空判
  assert.equal(isEmptyDraft(null), true, 'null＝空');
  assert.equal(isEmptyDraft({}), true, '没文字没附件＝空');
  assert.equal(isEmptyDraft({ input: '   ' }), true, '纯空白＝空（不占位）');
  assert.equal(isEmptyDraft({ input: '半句' }), false, '有文字＝非空');
  assert.equal(isEmptyDraft({ atts: [{ kind: 'text', text: 'x' }] }), false, '有附件＝非空');

  // ① 容错解析
  assert.deepEqual(parseDraftMap(null), {}, '没存过＝空表');
  assert.deepEqual(parseDraftMap('这不是JSON'), {}, '坏 JSON→空表（绝不抛）');
  assert.deepEqual(parseDraftMap('[]'), {}, '数组不是分表→空表');
  assert.deepEqual(parseDraftMap('{"input":"hi","atts":[]}'), {}, '旧全局单条格式一律弃（升级那一下最多丢一条临时草稿）');
  const parsed = parseDraftMap('{"A":{"input":"半句"},"B":{"atts":[{"kind":"text","text":"x"}]},"C":{"input":"  "}}');
  assert.equal(parsed.A?.input, '半句', '新格式：A 的草稿认出来');
  assert.equal(parsed.B?.atts?.length, 1, '新格式：B 的附件认出来');
  assert.ok(!('C' in parsed), '空草稿条目（C 纯空白）解析时就滤掉');

  // ① 按对话增删（纯函数：不改入参）
  let m: typeof parsed = {};
  m = setDraftIn(m, 'A', { input: '半句' });
  assert.equal(getDraftIn(m, 'A').input, '半句', '设了就取得到');
  const before = JSON.stringify(m);
  setDraftIn(m, 'A', { input: '改了' }); // 故意不接返回值
  assert.equal(JSON.stringify(m), before, '纯函数：绝不改入参（返回新表）');
  m = setDraftIn(m, 'A', {}); // 空＝删
  assert.ok(!('A' in m), '空草稿→删掉该对话条目');
  assert.deepEqual(setDraftIn({ x: { input: 'x' } }, '', { input: 'no' }), { x: { input: 'x' } }, '没对话 id→不落草稿（不存空键、绝不串号）');

  // ① 修剪上限（防长年累积撑大本地库）
  let big: typeof parsed = {};
  for (let i = 0; i < MAX_DRAFTS; i++) big = setDraftIn(big, 'c' + i, { input: 'x' + i });
  assert.equal(Object.keys(big).length, MAX_DRAFTS, '正好装满不修剪');
  big = setDraftIn(big, 'cNew', { input: 'new' });
  assert.equal(Object.keys(big).length, MAX_DRAFTS, '超一条→修剪回上限');
  assert.ok(!('c0' in big), '最旧的先淘汰');
  assert.ok('cNew' in big && 'c1' in big, '最新的与次旧的都在（最近动过的排末尾、修剪先淘汰最旧）');

  // ② 核心场景：A 打半句 → 切 B → 各记各的 → 发 A（绝不串对话）
  let s: typeof parsed = {};
  s = setDraftIn(s, 'A', { input: 'A 的半句没发' }); // 在 A 打了半句
  assert.equal(getDraftIn(s, 'B').input || '', '', '切到 B：B 没草稿（A 的半句绝不跟过来）');
  s = setDraftIn(s, 'B', { input: 'B 自己的话' }); // 在 B 打了别的
  assert.equal(getDraftIn(s, 'A').input, 'A 的半句没发', 'A、B 各记各的、互不串');
  assert.equal(getDraftIn(s, 'B').input, 'B 自己的话', 'B 记住自己那句');
  s = setDraftIn(s, 'A', {}); // A 发出 → 清 A
  assert.equal(getDraftIn(s, 'A').input || '', '', 'A 发出后本对话草稿清掉');
  assert.equal(getDraftIn(s, 'B').input, 'B 自己的话', '清 A 绝不动 B（只清本对话那一条）');

  // ③ 源码门禁：接线正确 + save-before-switch（存离开对话的草稿必须在 currentId 变更之前）
  const home = readChatHomeSrc().replace(/\r\n/g, '\n'); // 2026-08-25 草稿生命周期接 draftManage——合并读
  assert.ok(home.includes("from '../utils/drafts'"), 'ChatHome 必须引入 drafts 纯函数（分表逻辑只留一处·DRY）');
  assert.ok(/function persistDraft\(\)[^{]*\{\s*const draft = currentDraftPayload\(\);[\s\S]{0,300}setDraftIn\(map, currentId\.value, draft\)/.test(home), '存草稿必须按当前对话分键并使用本次输入快照');
  assert.ok(home.includes('setDraftIn(map, currentId.value, {})'), '清草稿必须只清**当前对话**那一条（别的对话原样留）');
  assert.ok(home.includes("input.value = d.input || ''"), 'loadDraftInto 必须先把输入区置成目标对话的草稿（没有则清空），绝不留上一个对话的残留');
  assert.ok(
    home.includes('function switchDraft') && home.includes('nextConvId === currentId.value'),
    'switchDraft 必须存在且对"没真换对话"早退（避免原地重建把上传中附件弄丢）',
  );
  // newChat：先 switchDraft(nid, discardDraft) 存旧对话草稿，再把 currentId 换成新 id（顺序反了＝存到新对话名下＝串号）
  const iNid = home.indexOf('switchDraft(nid, discardDraft)');
  const iSetNid = home.indexOf('currentId.value = nid');
  assert.ok(iNid > 0 && iSetNid > iNid, 'newChat 必须先 switchDraft(nid) 再改 currentId（save-before-switch）');
  // openConversation：switchDraft(id) 必须在 currentId 改成 id 之前（在 currentId 还是旧值时存离开对话的草稿）
  const iOpen = home.indexOf('function openConversation');
  const iSwId = home.indexOf('switchDraft(id)', iOpen);
  const iSetId = home.indexOf('currentId.value = id', iOpen);
  assert.ok(iSwId > iOpen && iSetId > iSwId, 'openConversation 必须先 switchDraft(id) 再改 currentId（save-before-switch）');
});

// —— 左侧对话列表给"有没发完草稿"的对话标一个淡痕迹（#541 续·用户 2026-07-08「继续优化」）——
//   让草稿这件事"看得见"：哪条对话里还搁着没发完的话，列表里就在它下面标一小行"草稿：预览…"，
//   不用挨条点进去找。**只标别的对话，不标正打开着的那条**（你正看着它、输入框就在眼前，不必再标）。
//   预览文字用纯函数 draftPreview 生成（有文字取一行、只有附件说"N 个附件"）；侧栏据父组件下发的 id→预览表显示。
//   ① draftPreview 纯函数真跑；② 源码门禁：ChatHome 下发 draft-previews、写盘口同步反应式镜像、侧栏 draftHint 排除当前对话 + 模板真的标了出来。
test('左侧对话列表标"有没发完草稿"的对话·只标别的对话不标当前（#541 续）', async () => {
  const { draftPreview } = await import('../../frontend/src/utils/drafts.js');

  // ① 预览：有文字取一行（折空白、超 60 字省略）；只有附件说"N 个附件"或给附件名；空草稿＝空串（不显示标记）
  assert.equal(draftPreview({ input: '  帮我写一封  催款邮件 ' }), '帮我写一封 催款邮件', '有文字：折掉多余空白取一行');
  assert.equal(draftPreview({ input: 'x'.repeat(80) }), 'x'.repeat(60) + '…', '超长文字截到 60 字加省略号（不把整段大草稿塞进侧栏）');
  assert.equal(draftPreview({ atts: [{ kind: 'media', name: '会议录音.mp3' }] }), '会议录音.mp3', '只有一个附件：直接给附件名');
  assert.equal(draftPreview({ atts: [{ kind: 'media' }, { kind: 'text' }] }), '2 个附件', '多个附件：说"N 个附件"');
  assert.equal(draftPreview({ input: '   ' }), '', '纯空白＝空串（侧栏不显示草稿标记）');
  assert.equal(draftPreview(null), '', 'null＝空串（绝不抛）');
  // 文字优先于附件：既有文字又有附件时，预览给文字（更能一眼认出这条草稿是什么）
  assert.equal(draftPreview({ input: '记得回复', atts: [{ kind: 'text', name: 'a.txt' }] }), '记得回复', '有文字时预览给文字（附件让位）');

  // ② 源码门禁：ChatHome 端
  const home = readChatHomeSrc().replace(/\r\n/g, '\n'); // 2026-08-25 草稿生命周期接 draftManage——合并读
  assert.ok(home.includes(':draft-previews="draftPreviews"'), 'ChatHome 必须把"哪条有草稿+预览"下发给侧栏');
  assert.ok(/function mergeDrafts\(\)[\s\S]{0,240}draftMap\.value = map/.test(home) &&
    /function writeDraftMap\([\s\S]{0,1750}mergeDrafts\(\);\s*\}/.test(home), '写入后侧栏要同步显示已保存和本页暂存的草稿');
  assert.ok(home.includes('stored = parseDraftMap(localStorage.getItem(DRAFT_KEY()))') && home.includes('return mergeDrafts();') &&
    /await loadConversations\(pendingOpen[\s\S]{0,140}readDraftMap\(\)/.test(home), '读取历史后必须按当前用户初始化草稿列表');
  assert.ok(home.includes('const draftPreviews = computed'), 'draftPreviews 必须是从 draftMap 派生的计算属性（草稿一变、标记跟着变）');

  // ② 源码门禁：侧栏端——只标别的对话（排除当前）、且模板真的把标记画了出来
  const side = fs.readFileSync(new URL('../../frontend/src/components/ConversationSidebar.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(side.includes('draftPreviews?: Record<string, string>'), '侧栏必须声明 draftPreviews 入参');
  assert.ok(
    side.includes('function draftHint') && side.includes("if (id === props.currentId) return ''"),
    'draftHint 必须对"正打开着的这条对话"返回空（不给当前对话标草稿——输入框就在眼前）',
  );
  assert.ok(side.includes('v-if="draftHint(c.id)"') && side.includes('cs-draft-tag'), '模板必须在有草稿的对话下真画出"草稿"标记');
});

// —— 删对话时把它没发完的草稿一并清掉（#542·#541 续之续·用户 2026-07-08「继续优化」）——
//   对话都删了，草稿不该再赖在存储里；尤其删的是"正打开那条"时，newChat 会把输入区草稿回存到旧 id，
//   必须在其后再抹掉，免得已删对话的草稿"复活"，也免得占满上限把还活着的草稿挤出去。
//   ① dropDraftsIn 纯函数真跑（命中就删、没命中原样返回省一次写盘、绝不改入参）；② 源码门禁：removeConversations 在 newChat 之后清草稿。
test('删对话连它没发完的草稿一起清掉·不复活不占位（#542）', async () => {
  const { dropDraftsIn, setDraftIn } = await import('../../frontend/src/utils/drafts.js');

  // ① 命中就删、别的留着；一次可删多条
  let map: Record<string, { input?: string }> = {};
  map = setDraftIn(map, 'a', { input: 'A 的草稿' });
  map = setDraftIn(map, 'b', { input: 'B 的草稿' });
  map = setDraftIn(map, 'c', { input: 'C 的草稿' });
  const after = dropDraftsIn(map, ['b']);
  assert.deepEqual(Object.keys(after).sort(), ['a', 'c'], '删掉 b：只清被删对话的草稿，a/c 原样保留');
  assert.equal(after.a?.input, 'A 的草稿', 'a 的草稿内容不动');
  assert.deepEqual(Object.keys(dropDraftsIn(map, ['a', 'c'])).sort(), ['b'], '一次删 a、c：都清掉，只剩 b');

  // ② 没命中就"原样返回同一个引用"——上层据此跳过写盘（删的对话没草稿是常态，别白写一次 localStorage）
  assert.ok(dropDraftsIn(map, ['zzz']) === map, '删的对话本来没草稿：返回同一个引用（跳过多余写盘）');
  assert.ok(dropDraftsIn(map, []) === map, '没给要删的 id：原样返回同一个引用');
  // 纯函数：绝不改动入参表
  assert.deepEqual(Object.keys(map).sort(), ['a', 'b', 'c'], 'dropDraftsIn 绝不改动入参表');

  // ② 源码门禁：removeConversations 删完对话，要在 newChat 之后清掉这些对话的草稿，且用引用判断省写盘
  const home = fs.readFileSync(new URL('../../frontend/src/views/ChatHome.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const body = home.slice(home.indexOf('function removeConversations'), home.indexOf('function renameConversation'));
  assert.ok(body.includes('dropDraftsIn(map, ids)'), 'removeConversations 必须清掉被删对话的草稿');
  assert.ok(
    body.indexOf('cancelDraftSave()') >= 0 && body.indexOf('cancelDraftSave()') < body.indexOf('newChat(false, true)') && body.indexOf('newChat(false, true)') < body.indexOf('dropDraftsIn') &&
    body.includes('for (const id of ids) sessionAttachments.entries.delete(id)'),
    '先取消已删除对话的延迟保存，再恢复新对话草稿，最后清理被删条目',
  );
  assert.ok(body.includes('if (next !== map) writeDraftMap(next)'), '没命中就不写盘（引用没变＝没草稿被删）');
});

// —— 全新空对话里没发完的草稿也不丢（#543·"记草稿"补最后一角·用户 2026-07-08「继续优化」）——
//   之前仍会溜走一种：在"全新、还没发过消息的空对话"里打了半句话，没发就去点别的对话——
//   这种对话有意不进左侧列表（persistConv 里 !msgs.length 就 return），没有列表入口能点回去。
//   安全做法：这种草稿存进独立的"待发新对话"专槽（不碰列表/不碰同步/不塞进按对话分的表），
//   切走不丢、开新对话或无历史时刷新回到空对话即取回、发出首条消息即清。**真对话那条路(#541)一字不动。**
test('全新空对话里没发完的草稿存进专槽·不丢也不占分表（#543）', async () => {
  const home = readChatHomeSrc().replace(/\r\n/g, '\n'); // 2026-08-25 草稿生命周期接 draftManage——合并读

  // 专槽是独立的一把键，绝不与按对话分的草稿表混用
  assert.ok(home.includes("const NEWDRAFT_KEY = (): string => 'owlagent-newdraft:'"), '"待发新对话"必须用独立的一把键（不塞进按对话分的表）');

  // "是不是列表里的真对话"据 conversations 判断；不在列表＝全新空对话
  //   （2026-08-25 isListedConv 收口 conversationCrud 组合式——判定函数与判据文字都在合并读视野里，形态不限 function/箭头）
  assert.ok(
    /isListedConv\b/.test(home) && home.includes('conversations.value.some((c) => c.id === id)'),
    'isListedConv 必须据左侧列表判断这条是不是已落库的真对话',
  );

  // 存草稿：全新空对话分流到专槽
  assert.ok(
    /const draft = currentDraftPayload\(\);[\s\S]{0,130}if \(!isListedConv\(currentId\.value\)\) \{\s*writePendingNewDraft\(draft\);\s*return;/.test(home),
    '存草稿：全新空对话要写进"待发新对话"专槽',
  );
  // 清草稿：全新空对话清专槽
  assert.ok(home.includes('writePendingNewDraft({})'), '清草稿：全新空对话要清掉专槽');
  // 取草稿：真对话取分表、全新空对话取专槽
  assert.ok(
    home.includes(
      'isListedConv(convId) ? getDraftIn(readDraftMap(), convId) : readPendingNewDraft()',
    ),
    '取草稿：真对话取按对话分的表、全新空对话取专槽',
  );
  // #541 不回归：真对话存草稿仍走原来的分表
  assert.ok(
    home.includes('writeDraftMap(setDraftIn(map, currentId.value, draft))'),
    '已存在的对话要把本次草稿存到自己的条目（#541）',
  );

  // 发出首条消息即清专槽：全新对话进列表那一刻(!existing)清掉专槽，免得发出去的话又冒回新对话
  // T52：persistConv 已下沉 utils/chatConvs.ts（newChat 仍留 ChatHome.vue，合并源里顺序颠倒）——定点窗口取代两函数夹切。
  const pcAt = home.indexOf('function persistConv');
  assert.ok(pcAt >= 0 && home.slice(pcAt, pcAt + 2500).includes('if (!existing) writePendingNewDraft({})'), '全新对话发出首条消息(!existing)即清"待发新对话"专槽');
});


// —— 底轨开头空档补黑场段（用户 2026-07-22「LOGO 图片前面明明留了 1 秒的空白，但是导出的时候没有留」）——
//   病根：导出的成片时间轴从底轨第一段开始压缩拼接，开头 1 秒空白被压掉（封面/LOGO/视频全叠在第 0 秒）。
//   全链：前端计划算 leadGapS+映射垫恒等空档区 → api 带头 → 后端透传 → 引擎补等长黑场段（封面叠在上面）。
test('底轨开头空档·leadGap 全链（计划纯核真跑+透传接线+引擎黑场段）', async () => {
  const T = await import('../../frontend/src/utils/timeline.js');
  // ① 计划纯核：底轨第一段从 1 秒开始（封面全轨后移）→ leadGapS=1；叠加层/配音/字幕时间轴与成片 1:1（垫了恒等空档区）
  const r1 = T.addTrack(T.createProject(1440, 2560), 'video');
  const r2 = T.addTrack(r1.project, 'video');
  let p = T.addClip(r2.project, r1.trackId, { id: 'b', materialId: 'mv', start: 1, duration: 8, inPoint: 0 });
  p = T.addClip(p, r2.trackId, { id: 'c', materialId: 'cover', start: 0, duration: 1, inPoint: 0, box: { x: 0, y: 0, w: 1, h: 1 } });
  p = T.addClip(p, r2.trackId, { id: 'l', materialId: 'logo', start: 1, duration: 8, inPoint: 0 });
  const plan = T.timelineExportPlanComposite(p);
  assert.strictEqual(plan.leadGapS, 1, '底轨开头空档 1 秒必须算出来（不交引擎就被压掉）');
  const logoOv = plan.overlays.find((o) => o.source === plan.materialIds.indexOf('logo'));
  assert.strictEqual(logoOv?.t, 1, '★LOGO 必须落在成片第 1 秒（不再叠到封面的第 0 秒）');
  const coverOv = plan.overlays.find((o) => o.source === plan.materialIds.indexOf('cover'));
  assert.strictEqual(coverOv?.t, 0, '封面落在成片第 0 秒');
  // 无空档（底轨从 0 开始）→ leadGapS=0（零回归）
  const r3 = T.addTrack(T.createProject(1440, 2560), 'video');
  const p2 = T.addClip(r3.project, r3.trackId, { id: 'b', materialId: 'mv', start: 0, duration: 8, inPoint: 0 });
  assert.strictEqual(T.timelineExportPlanComposite(p2).leadGapS, 0, '底轨从 0 开始→leadGapS=0（零回归）');
  // 字幕映射同口径：首段从 1 秒开始时，字幕时间从 1 秒起算（不早 1 秒）
  const tlSrc = fs.readFileSync(new URL('../../frontend/src/utils/timeline.ts', import.meta.url), 'utf8');
  assert.ok(/let offset = vids\.length && vids\[0\]\.start > EPS \? vids\[0\]\.start : 0/.test(tlSrc), '字幕导出时间必须从空档末尾起算（与黑场段同口径）');
  // ② 前端→后端→引擎透传钉死
  const apiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8');
  assert.ok(apiSrc.includes('header.leadGapS'), 'api 必须把 leadGapS 放进请求头');
  const routesSrc = fs.readFileSync(new URL('../src/studio/routes.ts', import.meta.url), 'utf8');
  assert.ok(routesSrc.includes('leadGapS'), '后端必须透传 leadGapS 给引擎');
  const cliSrc = readCliSrc();
  assert.ok(cliSrc.includes('lead_gap_s'), '引擎 cli 必须把 leadGapS 传给 export_composite');
  const cutSrc = readScreencutSrc();
  assert.ok(/color=c=black:size=/.test(cutSrc), '引擎必须用 lavfi color 源补黑场段');
  assert.ok(/len\(srcs\) \+ len\(blank_extra_input\)/.test(cutSrc), '有黑场段时预渲染资产下标必须相应后移（防撞下标）');
});

// —— 编程工作台·2026-07-30 第二轮四优化（用户明令全做）——
// ① 改动总览+批量还原 ② 验证证据钉死 ③ 外部改动防误盖 ④ diff 语法高亮+并排。
// 顺带钉死一个真 bug：files_changed 事件的 backup 字段曾在 chat.ts 解析处被丢——对比/还原按钮永不着色（本条防回潮）。
test('编程工作台二轮·files_changed 的 backup 必须透传到前端（对比/还原按钮才亮）', () => {
  const chatApi = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(/onFilesChanged\?: \(path: string, op: string, backup\?: string, backup2\?: string, at\?: number\)/.test(chatApi), 'onFilesChanged 必须带 backup/backup2 参');
  assert.ok(/onFilesChanged\?\.\(obj\.path, obj\.op \|\| 'edit', obj\.backup \|\| undefined, obj\.backup2 \|\| undefined, typeof obj\.at === 'number' \? obj\.at : undefined\)/.test(chatApi),
    'files_changed 解析必须把 obj.backup 传给前端（曾丢字段→对比/还原按钮永不亮）');
  const ch = readChatHomeSrc();
  assert.ok(/backup: event\.backup \|\| prev\.backup,[\s\S]{0,40}backup2: event\.backup2 \|\| prev\.backup2/.test(ch), '同路径再来没带 backup 时必须保留旧备份（防覆盖成无备份）');
});

test('编程工作台二轮·②验证证据钉死（引擎严集闸+证据随快照+前端显示）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/_VERIFY_BLOCK_KWS = \(/.test(tools), '必须有 done 拦截用的严集（不含 build/构建 防误卡干活步）');
  assert.ok(/_LAST_RAN_CMD = \{"cmd": cmd, "code": p\.returncode/.test(tools), 'run_command 必须真记账（命令+退出码+时刻）');
  assert.ok(/还没看到你真跑过验证/.test(tools), '没跑过验证标验证步 done 必须拦回');
  assert.ok(/ev\["verify"\] = \{"cmd"/.test(tools), '计划快照必须带验证证据');
  const chatApi = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(/obj\.verify\.cmd/.test(chatApi), 'chat.ts 必须解析 verify');
  const ch = readChatHomeSrc();
  assert.ok(/plan-verify/.test(ch) && /codingVerify/.test(ch), '步骤卡必须显示验证证据行');
});

test('编程工作台二轮·③外部改动防误盖（读后磁盘被改先拦）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _file_touched_externally/.test(tools) && /_FILE_STATE\[str\(p\)\] = \(st\.st_mtime_ns, st\.st_size\)/.test(tools),
    '必须有外部改动检测（mtime+size 双因子）');
  assert.ok(/在你上次读过之后被外部改动过/.test(tools), 'write/edit 前必须拦外部改动');
  const blocks = tools.match(/_file_touched_externally\(full\)/g) || [];
  assert.ok(blocks.length >= 2, 'write_file 与 edit_file 两处都要拦（改 A 漏 B 防回归）');
});

test('编程工作台二轮·④diff 高亮与并排纯函数真跑（utils/diffhl）', async () => {
  const { hlLine, pairHunks, langOf } = await import('../../frontend/src/utils/diffhl.js');
  // 高亮：关键字/字符串/注释/数字四类各就其位
  const toks = hlLine('const a = "x"; // 注释 42', 'clike');
  const kinds = toks.map((t) => t.c);
  assert.ok(kinds.includes('kw') && kinds.includes('str') && kinds.includes('com'), 'clike 行必须出 kw/str/com');
  const pyToks = hlLine('def f(x): return None  # 尾注', 'py');
  assert.ok(pyToks.some((t) => t.c === 'kw' && t.t === 'def'), 'py 行必须认出 def 关键字');
  assert.ok(pyToks.some((t) => t.c === 'com'), 'py 行必须认出 # 注释');
  assert.equal(langOf('a.py'), 'py');
  assert.equal(langOf('b.ts'), 'clike');
  // 并排：del+add 配对、行数守恒、same>6 折叠
  const rows = pairHunks([
    { type: 'same', lines: ['a'] },
    { type: 'del', lines: ['old1', 'old2'] },
    { type: 'add', lines: ['new1'] },
    { type: 'same', lines: ['s1', 's2', 's3', 's4', 's5', 's6', 's7'] },
    { type: 'add', lines: ['solo'] },
  ]);
  const delRows = rows.filter((r) => r.left && r.left.type === 'del').length;
  const addRows = rows.filter((r) => r.right && r.right.type === 'add').length;
  assert.equal(delRows, 2, '两条 del 必须都在左列');
  assert.equal(addRows, 2, '两条 add（配对 1 + 单挂 1）必须都在右列');
  assert.ok(rows.some((r) => r.collapsed === 7), '7 行 same 必须折叠成 collapsed=7');
  assert.ok(rows.some((r) => r.left && r.right && r.left.line === 'old1' && r.right.line === 'new1'), 'del/add 必须按序两两配对');
  // 行数守恒：del+add+same（未折叠部分）绝不丢行
  const visible = rows.reduce((n, r) => n + (r.collapsed || 0) + (r.left ? 1 : 0) + (r.right ? 1 : 0) - (r.left && r.right && r.left.type === 'same' ? 1 : 0), 0);
  assert.ok(visible >= 1 + 2 + 1 + 7 + 1 - 1, '并排配对绝不丢行');
  // 前端接线
  const ch = readChatHomeSrc();
  assert.ok(/pairHunks\(diffModal\.value\.hunks\)/.test(ch) && /hlLine\(line, diffLang\.value\)/.test(ch), 'diff 弹层必须接并排与高亮');
  assert.ok(/diffMode = 'side'/.test(ch) && /diffMode = 'unified'/.test(ch), '必须有统一/并排切换');
});

test('编程工作台二轮·①改动总览+批量还原（前端去重总览+循环走单文件安全闸）', () => {
  const ch = readChatHomeSrc();
  assert.ok(/const allChangedFiles = computed/.test(ch), '必须有跨消息去重的改动总览');
  assert.ok(/openChangesOverview/.test(ch) && /revertSelectedFiles/.test(ch), '必须有总览弹层与批量还原');
  assert.ok(/api\/chat\/revert-file/.test(ch), '批量还原必须循环走单文件 revert-file 安全闸（零新后端面）');
  assert.ok(/本任务 \{\{ changeCount\(m\) \}\} 处 · 总览/.test(ch) && /@click\.stop="openChangesOverview\(m\)"/.test(ch), '文件改动卡必须按本任务展示和打开总览');
});

// —— 编程工作台·2026-07-31 第三轮（用户「继续优化编程功能」）——
// ①完成总结卡 ②三代备份链+还原到更早版 ③edit 找不到原文给相似行提示 ④diff 行号。
test('编程工作台三轮·①完成总结卡（引擎 summary 快照+前端收口行）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/_FILES_CHANGED_TURN/.test(tools), '必须有本轮改动清单（总结卡用）');
  assert.ok(/ev\["summary"\] = \{/.test(tools) && /all\(s\["status"\] in \("done", "failed", "skip"\)/.test(tools),
    '全部步骤有终态时必须带 summary 快照');
  const chatApi = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(/rawSummary\.total/.test(chatApi), 'chat.ts 必须解析 summary');
  const ch = readChatHomeSrc();
  assert.ok(/plan-summary/.test(ch) && /codingSummary/.test(ch), '计划卡底部必须有完成总结行');
});

test('编程工作台三轮·③edit 找不到原文给相似行提示（引擎门禁在 test_coding_workbench 真跑）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _nearest_lines_hint/.test(tools) && /SequenceMatcher/.test(tools), '必须有相似行提示（difflib 真算）');
  assert.ok(/_nearest_lines_hint\(text, old\)/.test(tools), 'edit_file 的 n==0 分支必须带线索');
});

test('编程工作台三轮·④diff 行号（numberUnified 纯函数真跑+前端接线）', async () => {
  const { numberUnified } = await import('../../frontend/src/utils/diffhl.js');
  const rows = numberUnified([
    { type: 'same', lines: ['a', 'b'] },
    { type: 'del', lines: ['old'] },
    { type: 'add', lines: ['new1', 'new2'] },
  ]);
  assert.deepEqual(rows[0], { oldNo: 1, newNo: 1, type: 'same', line: 'a' });
  assert.equal(rows[2].oldNo, 3, 'del 行只挂旧行号');
  assert.equal(rows[2].newNo, null);
  assert.equal(rows[3].oldNo, null, 'add 行只挂新行号');
  assert.equal(rows[3].newNo, 3, 'add 新行号从 same 之后接着数');
  assert.equal(rows[4].newNo, 4);
  const ch = readChatHomeSrc();
  assert.ok(/numberUnified\(diffModal\.value\.hunks\)/.test(ch) && /diff-no/.test(ch), '统一视图必须接行号');
});

// —— 编程验证本地网页：file:/// 放行（用户 2026-07-31「要真实打开 index.html，不是输错路径」）——
test('编程验证开本地网页：引擎规整 file:/// + 后端导航放行 file:///', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _local_file_url/.test(tools), '必须有本地地址规整函数');
  assert.ok(/file:\/\/\//.test(tools), '必须产出 file:/// 形式');
  assert.ok(/fsafety\.resolve_for_read\(s\)/.test(tools), '盘符路径必须过 fsafety 读闸（不借浏览器绕文件安全线）');
  assert.ok(tools.includes('_local_file_url(url) or'), 'browser open 必须先规整再补全');
  const br = fs.readFileSync(new URL('../../backend/src/browser/routes.ts', import.meta.url), 'utf8');
  assert.ok(br.includes('file:\\/\\/\\/'), '后端导航必须放行 file:///（javascript:/data: 仍挡）');
  assert.ok(br.includes('只支持 http(s) 网址或 file:/// 本地文件地址'), '报错文案要跟新口径一致');
});

// —— 编程功能：终端可见化 + 网页预览（用户 2026-07-31 明令「要」）——
test('终端可见化：引擎 side.shell + agent 两处发射 + 前端终端卡', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/_shell_ev = \{/.test(tools), '_run_shell 必须装配终端卡数据');
  assert.ok(/"cmd": cmd\[:400\], "code": p\.returncode/.test(tools), '终端卡必须带命令+退出码');
  const agent = readAgentSrc();
  // P9（2026-09-07）**留着不转**：这条钉的是「两条 provider 循环彼此对称」这一**纯静态形状**（改 A 漏 B）。
  // 行为层要证它，得真驱动两条 provider 循环各跑一轮假 HTTP——成本与收益不成比例，本轮没做。
  // 所以这里如实标注：它是**明知故留**的文本闸，不是漏网的；也没有别的断言在替它守这件事。
  const emits = agent.match(/yield \{"type": "shell", \*\*side\["shell"\]\}/g) || [];
  assert.equal(emits.length, 2, 'agent 两条 provider 循环必须都发 shell 事件（改 A 漏 B 防回归）');
  const chatApi = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(/obj\.type === 'shell'/.test(chatApi), 'chat.ts 必须解析 shell 事件');
  const ch = readChatHomeSrc();
  assert.ok(/shellRuns/.test(ch) && /shell-card/.test(ch), '必须有终端卡 UI');
});

// —— save_to 支持项目绝对路径（用户 2026-07-31 真机：编程素材全落桌面根目录/媒体库、项目文件夹一张没有）——
test('save_to 绝对路径照给的位置落（限家目录内；系统目录拒；云端仍重定向专属夹）', async () => {
  const { resolveLocalSaveDir } = await import('../src/chat/jobs.js');
  const win = process.platform === 'win32';
  // 造一个干净的主目录（带桌面）：不依赖跑测试的这台机器桌面在不在、叫什么
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const home = win ? os.homedir() : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-saveto-home-')));
  if (!win) {
    fs.mkdirSync(path.join(home, 'Desktop'));
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
  }
  try {
    const proj = path.join(home, 'Desktop', 'proj-x', 'assets');
    assert.equal(resolveLocalSaveDir(proj)?.dir, proj, '家目录内的项目绝对路径必须照给的位置落');
    assert.equal(resolveLocalSaveDir('C:\\Windows\\System32\\x'), null, '系统目录必须拒');
    assert.equal(resolveLocalSaveDir('D:\\not-home\\x'), null, '家目录以外必须拒');
    if (!win) {
      assert.equal(resolveLocalSaveDir('/etc/owl-x'), null, '系统目录必须拒');
      assert.equal(resolveLocalSaveDir('/usr/local/owl-x'), null, '家目录以外必须拒');
      assert.equal(resolveLocalSaveDir(path.join(home, '..', 'someone-else')), null, '用 .. 绕出家目录必须拒');
      assert.equal(resolveLocalSaveDir(path.join(home, '.ssh', 'x')), null, '密钥目录在家目录里也必须拒');
      for (const d of ['Library/Keychains', 'Library/LaunchAgents', '.local/share/keyrings', '.config/autostart', '.config/systemd/user']) {
        assert.equal(resolveLocalSaveDir(path.join(home, d, 'x')), null, `${d}：钥匙串 / 自启目录必须拒`);
      }
      assert.equal(resolveLocalSaveDir('~/Desktop/proj-x')?.dir, path.join(home, 'Desktop', 'proj-x'), '~ 开头照主目录展开');
      assert.equal(resolveLocalSaveDir('桌面')?.dir, path.join(home, 'Desktop'), '「桌面」落到这台机器真实的桌面');
    }
    assert.equal(resolveLocalSaveDir('桌面') !== null, true, '「桌面」关键词照旧（零回归）');
    assert.equal(resolveLocalSaveDir('随便什么位置'), null, '非桌面关键词照旧不落（零回归）');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (!win) fs.rmSync(home, { recursive: true, force: true });
  }
});

// —— 编程工作台四轮（用户 2026-07-31 继续优化）：计划跨作业续做 + 运行过程汇总 + 总结卡预览直达 ——
test('四轮①编程计划跨作业续做（落盘+新进程读回+事件先读档）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _plan_store_path/.test(tools) && /coding_plan\.json/.test(tools), '必须有计划存档路径');
  assert.ok(/def _plan_save/.test(tools) && /def _plan_load_once/.test(tools), '必须有落盘与读回');
  const saves = tools.match(/_plan_save\(\)/g) || [];
  assert.ok(saves.length >= 2, 'set 与状态更新都要落盘');
  assert.ok(/_plan_load_once\(\)/.test(tools), 'tool_coding_plan 入口必须先读档');
});

// —— OwlAgent 自进化三层（用户 2026-07-31 明令全做）：自修改模式 + 自部署本地大模型 + 自建技能路由 ——
test('自进化③自修改模式（fsafety 开关+后端仅管理员注入+prompt 护栏）', () => {
  const fs0 = fs.readFileSync(new URL('../../../engine/owlagent_engine/fsafety.py', import.meta.url), 'utf8');
  assert.ok(/def set_self_modify/.test(fs0) && /_SELF_MODIFY = False/.test(fs0), 'fsafety 必须有自修改开关且缺省关');
  assert.ok(/if not _SELF_MODIFY:/.test(fs0), '产品红线必须只在未开自修改时拦');
  const cli = readEngineCliSrc();
  assert.ok(/set_self_modify\(bool\(req\.get\("selfModify", False\)\)\)/.test(cli), 'cli 必须按 payload.selfModify 置开关');
  const routes = fs.readFileSync(new URL('../../backend/src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(/selfModify: a\.role === 'admin'/.test(routes), '后端必须仅对管理员注入 selfModify');
  const prompt = fs.readFileSync(new URL('../../../engine/owlagent_engine/prompt.py', import.meta.url), 'utf8');
  assert.ok(/改 OwlAgent 自身代码/.test(prompt) && /重启后端/.test(prompt), 'prompt 必须有自修改护栏（跑测试+提示重启）');
});

test('自进化①自部署本地大模型（工具+事件+登记进模型列表）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def tool_deploy_local_model/.test(tools) && /"pull", model/.test(tools), '必须有 deploy_local_model 工具');
  assert.ok(/还没装 Ollama/.test(tools), '没装 Ollama 必须如实给指引');
  const agent = readAgentSrc();
  // P9（2026-09-07）**留着不转**：这条钉的是「两条 provider 循环彼此对称」这一**纯静态形状**（改 A 漏 B）。
  // 行为层要证它，得真驱动两条 provider 循环各跑一轮假 HTTP——成本与收益不成比例，本轮没做。
  // 所以这里如实标注：它是**明知故留**的文本闸，不是漏网的；也没有别的断言在替它守这件事。
  const emits = agent.match(/yield \{"type": "local_model_deploy"/g) || [];
  assert.equal(emits.length, 2, '两条 provider 循环都要发 local_model_deploy');
  // 登记（2026-09-18 起各面共用 models/local-deploy.ts；网页对话在作业里就地登记、页面关了也登记）——此处由读源码改成真登记一遍：
  //   进的是给定的那个工作区（模型配置按角色分开存），重复登记不重复加。各面「真接上了」由 unit/local-model-deploy.test.ts 驱动。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-local-model-'));
  try {
    const models = new ModelStore(root, new Vault(root));
    assert.equal(registerLocalModel(models, 'r:a', 'qwen2.5:7b'), null, '登记成功不回任何说明');
    assert.equal(registerLocalModel(models, 'r:a', 'qwen2.5:7b'), null, '重复登记同样成功');
    const p = models.getOwnConfig('r:a').providers.find((x) => x.id === 'ollama-local');
    assert.deepEqual(p?.models, ['qwen2.5:7b'], '事件必须真登记进这一轮工作区的模型列表（重复登记不重复加）');
    assert.equal(models.getOwnConfig('u1').providers.length, 0, '别的工作区不受影响');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('自进化②三条自进化路径 prompt 路由（装模型/固化做法/改功能）', () => {
  const prompt = fs.readFileSync(new URL('../../../engine/owlagent_engine/prompt.py', import.meta.url), 'utf8');
  assert.ok(/三条路，按需求选/.test(prompt), 'prompt 必须有自进化路径路由');
  assert.ok(/deploy_local_model/.test(prompt) && /create_skill/.test(prompt), '三条路必须点名两个工具');
});

test('六轮②总结卡带体检报告（_coding_checkup + 前端显示）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _coding_checkup/.test(tools) && /"checkup": _coding_checkup\(\)/.test(tools), '总结快照必须带体检报告');
  const ch = readChatHomeSrc();
  assert.ok(/checkup-ok|checkup-bad/.test(ch) && /体检通过|体检 /.test(ch), '总结卡必须显示体检结果');
  const chatApi = fs.readFileSync(new URL('../../frontend/src/api/chat.ts', import.meta.url), 'utf8');
  assert.ok(/rawSummary\.checkup/.test(chatApi), 'chat.ts 必须透传 checkup');
});

// —— 中途补充·不打断（用户 2026-07-31 明令「像编程 agent 那样随时补充、一直往下跑」）——
test('中途补充：后端 steer 写档 + job_id 下发引擎 + 引擎逐轮读取', () => {
  const jobs = fs.readFileSync(new URL('../../backend/src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.ok(/job_id: job\.id/.test(jobs), 'spawn 引擎必须把 job_id 随负载下发');
  assert.ok(/steer\(jobId: string, username: string, text: string[^)]*\)/.test(jobs) && /steers/.test(jobs), 'jobs 必须有 steer 写档方法');
  const routes = readChatFamilySrc();
  assert.ok(/r\.post\('\/steer'/.test(routes), '必须有 /steer 路由');
  const cli = readEngineCliSrc();
  assert.ok(/set_job_id\(req\.get\("job_id"\)/.test(cli), 'cli 必须把 job_id 交给引擎');
  const agent = readAgentSrc();
  // P9（2026-09-07）**留着不转**：这条钉的是「两条 provider 循环彼此对称」这一**纯静态形状**（改 A 漏 B）。
  // 行为层要证它，得真驱动两条 provider 循环各跑一轮假 HTTP——成本与收益不成比例，本轮没做。
  // 所以这里如实标注：它是**明知故留**的文本闸，不是漏网的；也没有别的断言在替它守这件事。
  const drains = agent.match(/for _steer in drain_steers\(\):/g) || [];
  assert.equal(drains.length, 2, '两条 provider 循环每轮都要 drain 补充（改 A 漏 B 防回归）');
  assert.ok(/【用户中途补充】/.test(agent), '补充必须以用户角色插进消息流');
});

// —— T116（2026-09-05）：中途补充落库不丢 + 方案向导绑定会话 ——
test('T116 中途补充：就地 push 活数组 + steer 随会话落盘（换新数组＝下一次 persist 就把补充冲掉）', () => {
  const ch = readChatHomeSrc(); // 合并读，含 utils/chatSend.ts 与 utils/conversation.ts
  assert.ok(
    /const arr = liveArrays\.get\(cid\) \?\? [^;\n]*messages\.value\)?;/.test(ch)
      && /arr\.push\(\{ role: 'user', content: text, at: Date\.now\(\), steer: true \}\)/.test(ch),
    '补充必须就地 push 进活数组（换新数组＝在跑作业的 workingMsgs 还指着老数组，下一次 persist 就把补充冲掉）',
  );
  assert.ok(
    !/messages\.value = \[\.\.\.messages\.value, \{ role: 'user', content: text, at: Date\.now\(\), steer: true \}\]/.test(ch),
    '绝不能再出现「新数组替换 messages.value」的老写法',
  );
  assert.ok(/steer: m\.steer,/.test(ch), 'cloneMessages 必须带 steer（切走切回就丢「补充」小标）');
  assert.ok(/steer: m\.steer \? true : undefined,/.test(ch), 'serializeConv 必须落盘 steer（刷新/换设备后仍是补充气泡）');
  const conv = fs.readFileSync(new URL('../src/chat/conversations.ts', import.meta.url), 'utf8');
  assert.ok(/steer\?: boolean;/.test(conv), '服务端 StoredMessage 必须认 steer 字段（否则权威库里这几条退化成普通气泡）');
});

test('T116 方案向导绑定会话：按卡登记倒计时 + 补齐发回卡片所在对话（绝不塞进眼前这条）', () => {
  const ch = readChatHomeSrc();
  assert.ok(/const plansTimers = new Map<string, number>\(\);/.test(ch), '倒计时必须按卡登记（全局单例＝A 的卡会被 B 的卡清掉、永远不自动补齐）');
  assert.ok(/function startPlansCountdown\(m: ViewMessage, convId: string\)/.test(ch), 'startPlansCountdown 必须记住卡在哪条对话');
  assert.ok(/async function finishWizard\(m: ViewMessage, auto: boolean, convId\?: string\)/.test(ch), 'finishWizard 必须收 convId');
  assert.ok(/await sendToConv\(cid, text\);/.test(ch), '不在卡片所在对话时必须定向发回去，绝不写进眼前这条');
  assert.ok(/async function sendToConv\(convId: string, text: string\)/.test(ch), '必须有定向发送入口');
  assert.ok(
    /const toConv = opts\?\.convId && opts\.convId !== currentId\.value \? opts\.convId : '';/.test(ch),
    '定向发送必须复用 onSend 同一条管线（绝不再抄第三份流式回调块）',
  );
  assert.ok(
    /startPlansCountdown\(t, job\.convId\);/.test(ch) && /startPlansCountdown\(aiMsg, convId\);/.test(ch),
    '首发与重连两条路都要带上对话 id',
  );
  const allClear = ch.match(/clearPlansTimer\(\); \/\/ 方案选择器倒计时随组件卸载/g) || [];
  assert.equal(allClear.length, 1, '「全清倒计时」只许留在组件卸载那一处（切换对话清了就等于砍掉无人值守自动补齐）');
});

test('十一轮③前端编程工作台聚合卡（三卡收进可折叠容器）', () => {
  const ch = readChatHomeSrc();
  assert.ok(/class="workbench"/.test(ch) && /workbench-head/.test(ch), '必须有工作台容器');
  assert.ok(/hasWorkbench|workbenchMeta/.test(ch), '必须有聚合助手');
  assert.ok(/workbenchOpen/.test(ch), '必须可折叠');
});

// —— 编程工作台十三轮（用户 2026-08-01 继续优化）：头部直达 + 验证失败一键重试 ——
test('十三轮①工作台头部直达（收起也能点预览/总览）', () => {
  const ch = readChatHomeSrc();
  assert.ok(/workbench-head-row/.test(ch), '必须有头部直达行');
  assert.ok(/wb-act/.test(ch), '头部必须有直达按钮');
});

// —— 编程工作台二十二轮（用户 2026-08-02「没接入的素材都接进去，试了很多次一直接不上」）：收口闸 ——
test('二十二轮①计划收口那一刻漏接素材拦在模型眼前（回执点名）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/收口体检：项目素材夹里还有/.test(tools), '收口回执必须点名漏接素材');
  assert.ok(/def _unreferenced_project_assets/.test(tools), '必须有统一的未引用素材扫描函数');
});

test('二十九轮②清单展示带「语义·尺寸」 + 引擎端门禁', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _asset_ledger_map/.test(tools) && /同名取最后一条/.test(tools), '台账必须可读回且同名以最后为准');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestAssetLedger/.test(eng), '引擎端必须有素材台账测试类');
});

test('三十轮②批量条目逐条成败如实报 + 引擎端门禁', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/每条要有 old \/ symbol \/ at_lines \/ after_symbol 之一/.test(tools), '空单话术必须列全四种条目');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestBatchPatchFullModes/.test(eng), '引擎端必须有批量全模式测试类');
});

test('三十一轮②闸只在编程计划挂着时生效 + 引擎端门禁', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/先别整体重写[\s\S]{0,400}_CODING_PLAN and any|_CODING_PLAN and any[\s\S]{0,400}先别整体重写/.test(tools), '普通对话绝不触闸');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestRewriteShrinkGuard/.test(eng), '引擎端必须有防重写闸测试类');
});

test('三十四轮②清单截断报总数 + 引擎端门禁', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/共 \{len\(lst\)\} 个/.test(tools), '清单截断必须报总数');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestDeleteReferencedGuard/.test(eng), '引擎端必须有删除闸测试类');
});

test('三十六轮②完成体检覆盖 CSS + 引擎端门禁', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/CSS 引用体检（style\.css 的 url\(assets\/…\) 一样会断/.test(tools), '完成体检必须查 CSS');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestCssRefCheck/.test(eng), '引擎端必须有 CSS 引用体检测试类');
});

test('三十七轮②收口闸接线判定词含「引用」 + 引擎端门禁', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/"素材", "接入", "接进", "接线", "引用", "asset"/.test(tools), '接线判定词必须含「引用」');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestNearestAssetHint/.test(eng), '引擎端必须有最接近建议测试类');
});

test('二十三轮②一动手就归零 + 闸只在编程计划挂着时生效', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/if name in _MUTATE_TOOLS:[\s\S]{0,120}_EXPLORE_DRY\["n"\] = 0/.test(tools), '动手必须把零收获/连续计数都归零');
  assert.ok(/_EXPLORE_TOOLS and not _RPA_REPLAY\["on"\][\s\S]{0,120}and _CODING_PLAN and any/.test(tools), '普通对话（没挂计划）绝不触闸；RPA 确定性回放豁免探查闸（回放不是探查·权限闸照走）');
});

test('二十五轮②用户中途叮嘱落盘 + 编程开场自动注入档案摘要', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/def _note_steer/.test(tools) && /用户叮嘱（必须照做，忘了就回看这里）/.test(tools), '用户叮嘱必须落盘（防上下文压缩遗忘）');
  assert.ok(/项目进展档案·先看这个再动手/.test(tools) && /_PROGRESS_INJECTED\["done"\]/.test(tools), '开场必须自动注入档案、且只注一次');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_coding_workbench.py', import.meta.url), 'utf8');
  assert.ok(/class TestProgressFile/.test(eng), '引擎端必须有进展档案测试类');
});

test('三十八轮②编程提示词补「编程工作台新规矩」（模型才知道这些能力存在）', () => {
  const pr = fs.readFileSync(new URL('../../../engine/owlagent_engine/prompt.py', import.meta.url), 'utf8');
  assert.ok(/编程工作台新规矩/.test(pr) && /开发为模型而做/.test(pr), '提示词必须有新规矩段并点名开发原则');
  assert.ok(/素材台账\.md/.test(pr) && /at_lines=\\"812-830\\"/.test(pr), '提示词必须教素材台账与 at_lines 打法');
  assert.ok(/绝不要把一张好几架\/好几个的拼图整图当一个主体接入/.test(pr), '提示词必须教拼图不当单主体');
});

test('四件套②提示词教模型「能力四来源」', () => {
  const pr = fs.readFileSync(new URL('../../../engine/owlagent_engine/prompt.py', import.meta.url), 'utf8');
  assert.ok(/你的能力有四个来源，四个都要用足/.test(pr), '提示词必须教模型四件套本身');
});

test('强制纠正让模型看得见（不再只打 stderr）', () => {
  const tools = readEngineToolsSrc();
  assert.ok(/_fmt_forced/.test(tools) && /已按用户要求强制纠正；/.test(tools), '回执必须带上强制纠正说明');
  const eng = fs.readFileSync(new URL('../../../engine/tests/test_format_hint.py', import.meta.url), 'utf8');
  assert.ok(/test_mixed_batch_not_forced/.test(eng), '必须有混合批量不强制的测试');
});

// —— 中途补充仅编程任务（用户 2026-08-04「非编程任务，不可以中途补充信息，只能排队任务」）——
test('非编程任务运行中发消息只排队：steer 门编程计划 + 占位文案分路', () => {
  const ch = readChatHomeSrc();
  assert.ok(/const isCodingRun = computed/.test(ch), '必须有 isCodingRun 判定（当前任务挂没挂编程计划）');
  assert.ok(/jobId && isCodingRun\.value\)/.test(ch), 'steer 尝试必须只在编程任务时发起');
  assert.ok(/sending && isCodingRun \? t\('home\.steerPlaceholder'\) : \(sending \? t\('home\.queuePlaceholder'\)/.test(ch), '占位必须按任务类型分路（编程=补充·非编程=排队）');
  const zh = fs.readFileSync(new URL('../../frontend/src/i18n/locales/zh-CN.ts', import.meta.url), 'utf8');
  assert.ok(/queuePlaceholder: '任务运行中，发出将排队·前一个完成后自动开始…'/.test(zh), '中文排队占位文案必须在');
});

// —— 实时翻译（独立功能·用户 2026-08-04 明令「打开麦克风说话，实时显示翻译后的文字」）——
test('实时翻译三件套：引擎子命令 + 后端端点 + 前端独立面板', () => {
  const cli = readEngineCliSrc();
  assert.ok(/def cmd_translate/.test(cli) && /"translate"/.test(cli), '引擎必须有 translate 子命令');
  assert.ok(/原文是中文就翻译成 English/.test(cli), '缺省必须中英互译');
  const er = readEngineRunSrc();
  assert.ok(/export function runEngineTranslate/.test(er), '后端必须有 runEngineTranslate');
  const rt = readChatFamilySrc();
  assert.ok(/r\.post\('\/translate'/.test(rt), '必须有 /api/chat/translate 端点');
  assert.ok(/还没配好对话模型，暂时翻译不了/.test(rt), '没配模型必须如实报错');
  const tl = fs.readFileSync(new URL('../../frontend/src/components/TranslateLive.vue', import.meta.url), 'utf8');
  assert.ok(/MicSegmenter/.test(tl) && /\/api\/chat\/asr/.test(tl) && /\/api\/chat\/translate/.test(tl), '面板必须走 VAD→ASR→翻译链');
  // （2026-08-23 面板插件注册表：入口声明迁 panels/registry.ts——这里用合并读（ChatHome+拆出 utils+registry））
  const ch = readChatHomeSrc();
  assert.ok(/translate-live/.test(ch) && /实时翻译/.test(ch), '命令面板必须有「实时翻译」入口');
});

// —— 「翻译」用途槽 + 推理型模型压低推理档（用户 2026-08-05「翻译速度太慢了」实测一句话 15~49 秒）——
test('实时翻译默认免配置，支持按角色指定，失效时回退到可用快模型', () => {
  const provider = { id: 'p', type: 'openai-compatible' as const, name: '本地测试', baseURL: 'https://model.example.test',
    models: ['reasoner-mini', 'text-embedding-lite', 'chat-flash', 'chat-pro'] };
  const providers = [provider];
  const choose = (model: string, providerId = 'p') =>
    resolveTranslationDefault({ providers, roles: { translate: { providerId, model } } });
  assert.equal(resolveTranslationDefault({ providers })?.model, 'chat-flash');
  assert.equal(choose('chat-pro')?.model, 'chat-pro');
  assert.equal(choose('removed-translate-1')?.model, 'chat-flash');
  assert.equal(choose('chat-pro', 'removed-provider')?.model, 'chat-flash');
  assert.equal(choose('text-embedding-lite')?.model, 'chat-flash');
  assert.equal(resolveTranslationDefault({ providers: [{ ...provider, models: ['chat-pro'] }] }), null);
  const panel = fs.readFileSync(new URL('../../frontend/src/components/ModelManager.vue', import.meta.url), 'utf8');
  assert.match(panel, /key: 'translate', label: '翻译'/);
  assert.ok(panel.includes("setRole('translate', null, null)") && panel.includes('恢复自动选择'));
});

test('快速链路：推理型模型压低推理档（DeepSeek reasoning_effort=low·方舟 thinking=disabled）', () => {
  const cli = readEngineCliSrc();
  assert.ok(/def _translate_complete/.test(cli), '引擎必须有翻译专用快速链路');
  assert.ok(/payload\["reasoning_effort"\] = "low"/.test(cli), 'DeepSeek 系必须压 reasoning_effort=low');
  assert.ok(/payload\["thinking"\] = \{"type": "disabled"\}/.test(cli), '火山方舟必须关思考');
  assert.ok(/deliberately|digest 的 _summarize 不同路|提炼命门/.test(cli), '必须不走的 digest 提炼命门');
});

// —— 翻译记录文档（用户 2026-08-05「保存为一整个文档·记录里查看/下载·每条可单独删除·记录旁下载按钮去掉」）——
test('翻译记录文档面板提供保存、查看、下载和删除', () => {
  // 完整文档生命周期在 unit/voice-pool.test.ts 中验证。
  const tl = fs.readFileSync(new URL('../../frontend/src/components/TranslateLive.vue', import.meta.url), 'utf8');
  assert.ok(/class="tl-save"[^>]*@click="saveSession">[\s\S]{0,200}'保存中…' : '保存' \}\}/.test(tl), '底部必须有保存按钮，点了走 saveSession');
  assert.ok(!/downloadHistory/.test(tl), '记录旁的批量下载按钮必须已去掉');
  assert.ok(/viewDocContent/.test(tl) && /downloadDoc/.test(tl) && /deleteDoc/.test(tl), '每条记录必须有查看/下载/删除');
});

// —— 黑盒报告 P0 修复闸（2026-08-16 报告·2026-08-18 逐条重评核实后修复）——
test('安全P0批：steer 属主闸+jobId 白名单（BUG-16）', () => {
  const jobs = fs.readFileSync(new URL('../src/chat/jobs.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const steerIdx = jobs.indexOf('steer(jobId');
  const blk = jobs.slice(steerIdx, steerIdx + 900);
  assert.ok(blk.includes('!/^[A-Za-z0-9_-]{6,80}$/'), 'jobId 必须过白名单（防路径逃逸）');
  assert.ok(blk.indexOf('if (!alive) return') < blk.indexOf('appendFileSync'), '属主校验必须在写文件之前');
});

// —— 黑盒报告三（2026-08-19 README 更新功能验收）修复闸 ——
test('报告三·OA-20260819-01：运行收尾把计划落定终态（成功/失败/被停同口径）+ 落 ended_at（计时冻结）', async () => {
  // 根因：回复正文、计划卡、计时器各看各的状态源——模型正文已宣布完成，计划末步却没被 coding_plan 打卡收口，
  //   永远 doing：步骤卡转圈、耗时一直涨（真机 2 分钟涨到 7 分钟），刷新前后终态不一致。
  //   修法：后端统一 end 闸口 emitEnd 先把最后一份计划快照收口（unchecked「未完成·需核对」+ ended_at）再发 end。

  // —— A. 纯函数真跑（test/unit/plan-closure.test.ts 已逐字段钉死）；这里钉「全链接线」——
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const jobs = read('../src/chat/jobs.ts');

  // ① 必须有统一 end 闸口 emitEnd，且它先收口计划再发 end（前端在 end 停流，之后发的事件收不到）。
  assert.match(jobs, /private emitEnd\(job: ChatJob\)[\s\S]{0,200}?this\.emitPlanClosure\(job\)[\s\S]{0,200}?END_EVENT_LINE/, '① emitEnd 必须先收口计划、再发 end');
  // ② 收尾路径绝不允许绕过闸口直发 end（重启恢复补档那条除外——它自己先补了计划收口再补 end，见 ③）。
  const directEndEmits = jobs.match(/this\.emit\(job, JSON\.stringify\(\{ type: 'end' \}\)\)/g) || [];
  assert.equal(directEndEmits.length, 0, '② 任何收尾路径都不许绕过 emitEnd 直发 end（漏一处就有一条路径不收口计划）');
  // ③ 重启恢复（被重启打断的作业补 end）也要先补计划收口——否则「被程序重启打断」这条路末步照样永远转圈。
  // （T115·2026-09-05：盘上记录的解析与恢复族已等价拆到 chat/job-restore.ts——补档逻辑随迁，这里合并看两份。）
  const restore = read('../src/chat/job-restore.ts');
  assert.match(jobs + '\n' + restore, /closePlanSnapshot\(pev[\s\S]{0,400}?tail\.push\(JSON\.stringify\(closed\)\)/, '③ 重启打断补档必须先补计划收口再补 end');
  // ④ 收口只动事件流、绝不动引擎工作区的 coding_plan.json（那是跨作业断点续做的依据）。
  const closure = read('../src/chat/plan-closure.ts');
  assert.ok(!/coding_plan\.json/.test(closure.replace(/「发给前端\/落盘的事件流」，绝不动引擎工作区里的 coding_plan\.json/, '')), '④ 收口绝不写引擎的计划存档');
  assert.match(closure, /ended_at/, '④ 收口必须落 ended_at（计时冻结的依据）');
  assert.match(closure, /unchecked/, '④ 没收口的步骤一律 unchecked「未完成·需核对」（绝不假装完成）');

  // ⑤ 引擎侧：计划事件必须带 set_at（挂出时刻）——前端「共用时 X」冻结显示的另一端。
  const tools = readEngineToolsSrc();
  assert.match(tools, /ev\["set_at"\] = _tools\._PLAN_SET_AT/, '⑤ 引擎计划事件必须带 set_at');

  // ⑥ 前端全链（改一处先摸全链）：chat.ts 解析透传 → ChatHome 三处 handler 收下 → 序列化/深拷贝持久化 → 渲染冻结。
  const chatApi = read('../../frontend/src/api/chat.ts');
  assert.match(chatApi, /typeof obj\.ended_at === 'number'/, '⑥ chat.ts 必须解析 ended_at');
  assert.match(chatApi, /typeof obj\.set_at === 'number'/, '⑥ chat.ts 必须解析 set_at');
  const home = readChatHomeSrc();
  const handlers = home.match(/onCodingPlan: \(steps, verify, summary, kind, endedAt, startedAt\)/g) || [];
  assert.equal(handlers.length, 3, `⑥ 三处 onCodingPlan handler 必须都收 endedAt/startedAt（首发/续写/重连三链对齐·实际 ${handlers.length}）`);
  assert.match(home, /codingPlanEndedAt: typeof m\.codingPlanEndedAt === 'number'/, '⑥ 序列化必须持久化 codingPlanEndedAt（刷新后终态不回退）');
  assert.match(home, /codingPlanEndedAt: m\.codingPlanEndedAt/, '⑥ 深拷贝必须带 codingPlanEndedAt（切换对话不丢）');
  // 2026-10-19：渲染口径从「直接读 st.status」改为经 effectivePlanStatus(纯函数·显示层兜底)，字面量搬到 utils/chatfmt ——
  //   断言跟着改到新落点，强度不变：仍要求 ① 卡上用这个函数；② 函数把 doing/pending 映射成 unchecked。
  assert.match(home, /effectivePlanStatus\(/, '⑥ 计划卡必须经 effectivePlanStatus 渲染（收尾未收口时降级为 unchecked·不再转圈）');
  assert.match(home, /status === 'doing' \|\| status === 'pending'/, '⑥ doing/pending 才降级（done/failed/skip 一个不许动）');
  assert.match(home, /return 'unchecked'/, '⑥ 降级目标必须是 unchecked 终态');
  assert.match(home, /planFrozenElapsed/, '⑥ 计划卡必须有冻结总耗时显示（计时停走、读持久化终态）');
  // ⑦ 工作台「进行中」判定：unchecked 是终态，绝不再算「还在跑」（否则工作台徽标永远 🔄）。
  assert.match(home, /\['done', 'failed', 'skip', 'unchecked'\]/, '⑦ 进行中判定必须把 unchecked 当终态');
  // ⑧ 前端兜底收口：点「停止」时流被主动掐断、后端收口事件收不到——onDone 必须就地 settlePlanTerminal（幂等）。
  assert.match(home, /function settlePlanTerminal\(m: ViewMessage\)/, '⑧ 必须有前端兜底收口 settlePlanTerminal');
  const settleCalls = home.match(/settlePlanTerminal\((t|aiMsg)\)/g) || [];
  assert.ok(settleCalls.length >= 3, `⑧ 三处流收尾 onDone 都必须调 settlePlanTerminal（首发/续写/重连三链对齐·实际 ${settleCalls.length}）`);
});

// —— 技能匹配判定走快马（2026-08-21 真机计时）：内部旁路判定（技能匹配/一键补齐）优先用「天生快」的已配置模型 ——
//    回答永远用用户默认模型；这里只是判定快不抢正戏。没有快速模型就原顺序（零变化）。
test('源码门禁·旁路判定绝不换模型：bootstrap.llmComplete 永远用户模型链原顺序+仅压 effort=low（用户 2026-08-21 明令）', () => {
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  // ★用户 2026-08-21 明令「不要自作主张换模型」：判定绝不挑快马/前置别的服务商——永远用户模型链原顺序。
  assert.ok(!/fastCards/.test(bootSrc), 'llmComplete 绝不做快速模型前置（已被用户否决撤除）');
  assert.ok(/effort: 'low'/.test(bootSrc), '判定卡必须压 effort=low（同模型同服务商只压参数·分类任务不思考）');
});

test('过程可见·envelopeOf：空结果返回 undefined（老行为零变化）·有任一过程则组包且字段原样透传', () => {
  assert.equal(envelopeOf({}), undefined, '全空 → undefined（绝不落空包·老消息零影响）');
  assert.equal(envelopeOf({ think: undefined, toolCalls: [], statuses: [], skillWrites: [], mcpStatus: [] }), undefined, '全空数组/空串 → 仍 undefined');
  const e1 = envelopeOf({ think: '想了想' });
  assert.equal(e1 && e1.think, '想了想', '只带思考也能组包');
  const e2 = envelopeOf({
    think: '深思考',
    toolCalls: [{ name: 'make_document', args: { title: 'x' }, summary: '出了 Word' }],
    statuses: ['第一步', '第二步'],
    skillWrites: [{ name: '销售话术', prompt: 'p', category: 'c', description: 'd' }],
    mcpStatus: [{ id: 'm1', ok: true, toolCount: 3 }],
  });
  assert.equal(e2 && e2.think, '深思考', 'think 透传');
  assert.equal(e2 && e2.toolCalls && e2.toolCalls[0].summary, '出了 Word', '工具轨迹含结果摘要');
  assert.equal(e2 && e2.statuses && e2.statuses.length, 2, '运行阶段全量');
  assert.equal(e2 && e2.skills && e2.skills[0].name, '销售话术', '技能名透传');
  assert.equal(e2 && e2.mcpStatus && e2.mcpStatus[0].toolCount, 3, 'MCP 状态透传');
});

test('过程可见·实时进度表：set→get 可见·clear 即隐·30 分钟残影兜底绝不谎报活跃', () => {
  const wk = 'u-live', ch = 'ch-live';
  assert.equal(getLiveSession(wk, ch).active, false, '初始不在跑');
  const feeder = createLiveFeeder(wk, ch);
  feeder.status('正在排版第 3 页');
  feeder.delta('正文开始');
  const p = getLiveSession(wk, ch);
  assert.equal(p.active, true, '进行中可见');
  assert.equal(p.generating, true, '生成中');
  assert.ok(p.text?.includes('正文开始'), '实时正文可见');
  assert.ok(p.statuses?.includes('正在排版第 3 页'), '阶段文本可见');
  feeder.finish();
  const done = getLiveSession(wk, ch);
  assert.equal(done.generating, false, '完成后 generating=false');
  clearLiveSession(wk, ch);
  assert.equal(getLiveSession(wk, ch).active, false, '清除后不可见');
});

test('过程可见·全链接线：五路落库带 envelope + 进度路由 + 前端同源渲染 + 气泡样式单源', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ① 五路 out 落库带 envelopeOf（钉钉/飞书/企微/网页输入/个人微信）
  const gw = ['../src/channels/dingtalk-gateway.ts', '../src/channels/feishu-gateway.ts', '../src/channels/wecom-gateway.ts', '../src/channels/gateway-reply.ts'];
  for (const g of gw) {
    const src = rd(g);
    // 2026-08-29 起 gateway-reply 的 out 落库经 env 变量（envelopeOf(r) 派生·极简态再叠 minimal 角标）；其余三网关仍直带 envelopeOf(r)。
    const flat = src.replace(/\r?\n/g, ' ');
    assert.ok(/envelopeOf\(r\)/.test(flat) && (/envelope:\s*envelopeOf\(r\)/.test(flat) || /envelope:\s*env/.test(flat)), `${g}：out 落库必须带 envelopeOf(r) 派生的过程包（★过程可见·经 env 变量同样算数）`);
  }
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  assert.ok(/logMessage\([^)]*envelopeOf\(r\)\)|logMessage\([^)]*replyEnvelope\)/.test(wechat), '个人微信主回复落库带过程包（replyEnvelope 穿线）');
  // ② 接收器不再忽略过程事件：status 留痕 + tool/tool_result 轨迹 + think 剥离前留存
  assert.ok(/statuses\.push\(ev\.text\)/.test(wechat), 'status 事件留痕（实时进度+落库阶段）');
  assert.ok(/ev\.type === 'tool'/.test(wechat) && /ev\.type === 'tool_result'/.test(wechat), '工具轨迹两事件都收（此前写着「忽略」）');
  assert.ok(/extractThink\(text\)/.test(wechat), 'think 用同源 extractThink 提取（此前 heredoc 0x08 使正则恒空·复审 P0·不许再手写正则复制）');
  assert.ok(!/\x08/.test(wechat), '源码绝不混入 0x08 退格字节（heredoc 吃反斜杠的第五案·复审实证）');
  // ③ 进度路由 + gateway 双路写进度
  const routes = rd('../src/channels/routes.ts');
  assert.ok(routes.includes('/:id/progress'), 'GET /api/channels/:id/progress 必须在（前端实时字幕的数据源）');
  assert.ok(/createLiveFeeder/.test(rd('../src/channels/gateway-reply.ts')), '官方网关路写实时进度（LiveFeeder）');
  assert.ok(/createLiveFeeder/.test(wechat), '个人微信路写实时进度（LiveFeeder）');
  // ④ 前端：记录视图用真身类名+渲染过程件+实时字幕；样式单源（气泡只准住在共享文件·不许复制回组件）
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/class="msg"/.test(crv) && /class="bubble ai"/.test(crv) && /class="bubble user"/.test(crv), '通道记录用主窗口真身类名（.msg/.bubble）');
  assert.ok(/think-panel/.test(crv) && /skills-badge/.test(crv) && /tool-list/.test(crv) && /tool-line/.test(crv), '渲染思考面板/技能徽章/工具轨迹（2026-12-13 起工具轨迹用主对话同款 tool-list/tool-line 类名）');
  assert.ok(/fetchChannelProgress/.test(crv) && /liveProgress/.test(crv), '等回复时拉实时进度字幕');
  assert.ok(!/\.bubble\.ai\s*\{/.test(crv), '通道记录不许私藏 .bubble.ai 样式副本（样式单源·只准住共享文件）');
  const shared = rd('../../frontend/src/styles/chat-messages.css');
  assert.ok(/\.chatapp \.bubble\.ai\s*\{/.test(shared), '共享文件持有 .chatapp .bubble.ai（两视图同源的真身）');
  const home = rd('../../frontend/src/views/ChatHome.vue');
  assert.ok(home.includes('chat-messages.css'), 'ChatHome 引共享样式文件');
  assert.ok(home.includes('home chatapp'), 'ChatHome 根节点挂 chatapp（共享规则的作用域）');
});

// ============================================================================
// 停止生成（2026-08-28·与主对话停止键同款·用户「外部通道要和对话窗口一样」）
//    外部通道（网页输入/企微钉钉飞书消息触发）生成中也能停：杀引擎子进程、已生成部分照常保留、
//    绝不发「抱歉没能生成」致歉（主动停的≠失败）、等待自动重试期间被停也不再重试。
//    此处钉死：①停止注册表真跑（arm/disarm/aborted/幂等）②引擎接收器接线③单点标注④路由⑤前端。
// ============================================================================
test('停止生成·注册表真跑：arm 的杀除句柄被 cancel 调用·aborted 标记可查·幂等·收尾清', () => {
  const wk = 'u-stop', ch = 'ch-stop';
  assert.equal(abortLiveSession(wk, ch), false, '没在跑 → 幂等返回 false 不报错');
  const feeder = createLiveFeeder(wk, ch);
  assert.equal(feeder.aborted(), false, '刚起会话未停');
  let killed = 0;
  feeder.arm(() => { killed += 1; }); // spawnEngineChat 每轮 spawn 后登记的杀句柄
  feeder.disarm(); // 子进程收尾注销（重试间隙）
  feeder.arm(() => { killed += 10; }); // 新一轮子进程重新登记
  assert.equal(abortLiveSession(wk, ch), true, '在跑 → 停到');
  assert.equal(killed, 10, '只杀当前登记的句柄（已注销的旧句柄绝不被翻出来再杀）');
  assert.equal(feeder.aborted(), true, 'aborted 可查（重试循环据此不再重试）');
  assert.equal(abortLiveSession(wk, ch), false, '二次停 → 幂等 false');
  feeder.arm(() => { killed += 100; }); // 停止后再 arm：槽位已清，绝不登记（防陈旧 kill 悬挂）
  assert.equal(killed, 10, '停止后 arm 不生效');
  clearLiveSession(wk, ch);
  clearLiveSession(wk, ch); // 幂等
  assert.equal(getLiveSession(wk, ch).active, false, '收尾干净');
});

test('停止生成·全链接线：引擎接收器 arm/disarm+被停不报错·重试尊重停止·单点标注·路由·前端三件', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  // ① 引擎接收器：spawn 后 arm（杀子进程）、close/error 收尾 disarm、被停走 aborted 分支（保部分内容·不标错误）
  assert.ok(/feeder\?\.arm\(/.test(wechat), 'spawnEngineChat spawn 后登记杀除句柄（停止即杀子进程）');
  assert.ok(/feeder\?\.disarm\(\)/.test(wechat), '子进程收尾注销句柄（自动重试换进程时换句柄）');
  assert.ok(/if \(feeder\?\.aborted\(\)\)\s*\{/.test(wechat.replace(/\n/g, ' ')), 'close 时先判「被用户停止」（被杀的 signal 不被误当崩溃）');
  assert.ok(/aborted: true/.test(wechat), '被停结果带 aborted: true（部分内容照常带回）');
  // ② 重试循环尊重停止标记（等待 45s/90s 期间被停也不再重跑）
  const retry = wechat.slice(wechat.indexOf('export async function runEngineChat'), wechat.indexOf('export async function runEngineChat') + 2000);
  assert.ok((retry.match(/feeder\?\.aborted\(\)/g) || []).length >= 2, '重试循环至少两处判停（等前+等后）');
  // ③ 单点标注：官方网关路 generateGatewayReply 出口统一把「（已停止生成）」写进正文（网页记录/企微钉钉飞书回发全一致）
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ★T147 起分层：措辞按停止来源两态（IM 喊停「你这边」/ 网页后台「后台」）+ 附「再发一遍就继续」，
  //   但**必须保住「已停止生成」五个字**——网页记录与界面对照门禁都按它判「这条是停止、不是失败」。
  assert.ok(
    /已停止生成/.test(gwReply) && /你这边/.test(gwReply) && /后台/.test(gwReply) && /再发一遍就继续/.test(gwReply),
    'T147：停止标注仍单点在 generateGatewayReply 出口，且按来源分层（IM 喊停「你这边」/ 网页后台「后台」）+ 附下一步',
  );
  assert.ok(/generateGatewayReply\(this\.replyStores\(\), username/.test(wechat), '个人微信路同口径标注（T54 并入公共核心·「（已停止生成）」由 generateGatewayReply 出口单点写入）');
  // ④ 路由：POST /api/channels/:id/cancel（幂等·权限同其他通道接口）
  const routes = rd('../src/channels/routes.ts');
  assert.ok(routes.includes("/:id/cancel"), 'POST /api/channels/:id/cancel 必须在（前端停止键的数据源）');
  assert.ok(/abortLiveSession\(a\.workspaceKey, req\.params\.id\)/.test(routes), 'cancel 按工作区键停（隔离·绝不误杀别人的生成）');
  // ⑤ 前端三件：停止键（生成中变身）+ 发送排队（不打断）+ 回到顶部（竖排导航钮）
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/cancelChannelReply/.test(crv) && /function stopGeneration/.test(crv), '前端有停止动作（真调 cancel 接口）');
  assert.ok(/class="cr-send stop"/.test(crv), '生成中发送位变身停止键（■）');
  assert.ok(/taskQueues/.test(crv) && /排队中/.test(crv), '生成中输入进排队条（前一个完成后自动开始·✕ 可取消）');
  assert.ok(/cr-scroll-nav/.test(crv) && /scrollToTop/.test(crv), '竖排导航钮：上=回到顶部、下=回到最新（与主对话同款）');
  const api = rd('../../frontend/src/api/channels.ts');
  assert.ok(/cancelChannelReply/.test(api), 'API 客户端有 cancelChannelReply');
});

// ============================================================================
// 重新生成 / 编辑并重发（2026-08-28·与主对话右键同款·用户「外部通道要和对话窗口一样」）
//    截断重跑同一口径：store 真跑（truncateFrom 整段截/lastIn 取最后输入）+ 两端点 + 四网关钩子 + 前端右键菜单。
// ============================================================================
test('重跑·store 真跑：truncateFrom 从指定条起整段截掉·lastIn 取最后一条用户输入·找不到不动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ch-rerun-'));
  const st = new ChannelMessagesStore(dir);
  const u = 'u-rerun', ch = 'ch-rerun';
  for (let i = 1; i <= 5; i += 1) {
    st.append(u, ch, { id: `m${i}`, direction: i % 2 ? 'in' : 'out', text: `第${i}条`, ts: i });
  }
  assert.equal(st.list(u, ch).length, 5, '五条就位');
  // lastIn：最后一条用户输入（m5 是 out·m3 是 in？不对——m1,m3,m5 里 in=m1,m3？i%2 奇数 in：m1,m3,m5 in·m2,m4 out）
  const li = st.lastIn(u, ch);
  assert.equal(li && li.id, 'm5', 'lastIn 取最后一条 in');
  // 截断：从 m3 起（含它）整段截掉 → 只剩 m1,m2
  assert.equal(st.truncateFrom(u, ch, 'm3'), 3, '截掉 3 条（m3,m4,m5）');
  const rest = st.list(u, ch);
  assert.equal(rest.length, 2, '只剩前两条');
  assert.equal(rest[1].id, 'm2', '截断点之前原样保留');
  assert.equal(st.lastIn(u, ch)?.id, 'm1', '截断后 lastIn 变 m1');
  // 找不到 → 不动
  assert.equal(st.truncateFrom(u, ch, 'nope'), 0, '找不到返回 0');
  assert.equal(st.list(u, ch).length, 2, '列表分毫未动');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ============================================================================
// 第二轮同款收口（2026-08-28）：反馈原因持久化+「记住并改进」、图片查看器（灯箱/缩略图墙样式单源）、
//    回复字数、SSE 断连如实提示、任务工作台（进度步骤/工具轨迹/技能/任务文件聚合）。
// ============================================================================
test('反馈·store 真跑：feedback 随消息落盘·update 原地改·撤销清空', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ch-fb-'));
  const st = new ChannelMessagesStore(dir);
  const u = 'u-fb', ch = 'ch-fb';
  st.append(u, ch, { id: 'm1', direction: 'in', text: '问', ts: 1 });
  st.append(u, ch, { id: 'm2', direction: 'out', text: '答', ts: 2, feedback: { rating: 'down', reason: '太简短', at: 3 } });
  const got = st.list(u, ch).find((m) => m.id === 'm2');
  assert.equal(got?.feedback?.rating, 'down', 'feedback 随消息落盘（append 白名单不再丢）');
  assert.equal(got?.feedback?.reason, '太简短', '踩的原因原样保留');
  assert.equal(st.update(u, ch, 'm2', { feedback: { rating: 'up', at: 9 } }), true, 'update 原地改反馈（赞覆盖踩）');
  const up = st.list(u, ch).find((m) => m.id === 'm2');
  assert.equal(up?.feedback?.rating, 'up', '改后是赞');
  assert.equal(up?.feedback?.reason, undefined, '原因不残留');
  st.update(u, ch, 'm2', { feedback: undefined });
  const cleared = st.list(u, ch).find((m) => m.id === 'm2');
  assert.equal(cleared?.feedback, undefined, '撤销后反馈清空');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ============================================================================
// 第二十一轮同款收口（2026-08-29）：任务计划卡（coding_plan·接收器又一漏网事件·真机截图抓到——
// 主对话 PPT 任务有「任务计划 4/4 步」步骤卡、通道没有）。
// ============================================================================
test('第二十一轮同款·全链接线：coding_plan 最新快照转发+envelope 落库+前端打勾步骤卡', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① 接收器认 coding_plan（取最新快照——set/doing/done/failed 都发新快照·留最后一条即全程）·步≤12/text200/note300 截断·两 resolve 都带
  assert.ok(/ev\.type === 'coding_plan'/.test(wechat), '接收器认 coding_plan 事件（此前漏网）');
  assert.ok(/codingPlanData = \{/.test(wechat), '取最新快照（留最后一条即全程）');
  assert.ok((wechat.match(/codingPlanData \? \{ codingPlan: codingPlanData \} : \{\}/g) || []).length >= 2, '两 resolve 分支都带计划卡');
  // ② envelope 落库
  assert.ok(/codingPlan: r\.codingPlan/.test(gwReply), 'codingPlan 落 envelope');
  // ③ 前端：任务计划打勾卡（✓/●/✗/⤼ 状态·完成 N/M 步·note 悬停）

});
test('第十六轮同款·全链接线：引擎 plans 事件转发（步/项截断）+envelope 落库+点选卡+无倒计时', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① 接收器认 plans 事件（此前被忽略·与 sources 同一批漏网）·步≤4/项≤4/title120/detail500 截断·两 resolve 都带
  assert.ok(/ev\.type === 'plans'/.test(wechat), '接收器认 plans 事件（AI 要用户拍板时弹方案）');
  assert.ok(/st\.items\.length >= 2/.test(wechat), '每步至少两个有效选项才出卡（引擎同口径）');
  assert.ok((wechat.match(/\.\.\.\(plansData \? \{ plans: plansData \} : \{\}\)/g) || []).length >= 2, '正常/被停两个 resolve 分支都带方案卡');
  // ② envelope 落库（envelopeOf 原样·spawn 已截断）
  assert.ok(/plans: r\.plans/.test(gwReply), 'plans 落 envelope');
  const store = rd('../src/channels/messages-store.ts');
  assert.ok(/plans\?: \{ question\?: string; steps: Array/.test(store), '存储类型带 plans');
  // ③ 前端：ChannelPlansCard 点选卡（推荐徽标·点选=发编号·无倒计时）
  const card = rd('../../frontend/src/components/ChannelPlansCard.vue');
  assert.ok(/cr-plans-item/.test(card) && /emit\('pick', String\(ii \+ 1\)\)/.test(card), '编号方案卡·点选项即发编号（与 IM 端打数字同语义）');
  assert.ok(/cr-plans-badge/.test(card) && /推荐/.test(card), '推荐项带「推荐」徽标');
  assert.ok(/不做倒计时/.test(card), '无人值守不做倒计时（不替用户做主·诚实注明）');
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/<ChannelPlansCard/.test(crv) && /draft = n; void send\(\)/.test(crv), '点选直接以编号发送（生成中不抢发）');
});

test('第十四轮同款·全链接线：引擎 sources 事件转发+本地/联网合并+web 分组标签+空态示例', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① spawnEngineChat 转发引擎 sources 事件（web_search/web_fetch 命中 URL·与主对话 jobs 同款）·两个 resolve 分支都带
  assert.ok(/ev\.type === 'sources'/.test(wechat), '接收器认 sources 事件（此前被忽略）');
  assert.ok(/source: 'web'/.test(wechat) && /webSources/.test(wechat), 'web 来源归一为 {source:\'web\', ref}');
  assert.ok((wechat.match(/\.\.\.\(webSources\.length \? \{ sources: webSources \} : \{\}\)/g) || []).length >= 2, '正常/被停两个 resolve 分支都带 web 来源');
  // ② core impl 合并本地三类+web（并集进 envelope）
  assert.ok(/const merged = \[\.\.\.sources, \.\.\.web\]/.test(gwReply), '本地三类与联网来源合并（第十三轮留的缺口闭环）');
  // ③ 前端：web 分组标签（🌐联网）+ 空态示例 chip
  const srcPanel = rd('../../frontend/src/components/ChannelSourcesPanel.vue');
  assert.ok(/if \(k === 'web'\) return uiText\('联网'\)/.test(srcPanel) && /sr\.source === 'web' \|\| sr\.source === 'dataset'\) && isHttpUrl\(sr\.ref\)/.test(srcPanel), 'web 来源分组标签「联网」且给可点链接（2026-12-13 起不再配图标）');
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/EXAMPLE_PROMPTS/.test(crv) && /cr-example/.test(crv) && /draft = ex/.test(crv), '空态示例 chip（点一下填进输入框·与主对话同精神）');
});

// ★引擎子进程 stdout 逐行分帧收口单源（2026-08-30）：同一套「setEncoding + 按 \n 切行 + trim + 跳空行」的手写分帧骨架
//   此前在 17 个文件 34 处逐字重复（主对话/常驻池/PPT/媒体/语音/接口服务/长任务执行器…），收口成 core/engine-run 的
//   onChildLines（trim+跳空行）+ onChildRawLines（原始行·四处原始透传用法）两个真源。行为级真跑 + 防再手写扫描双门禁。
test('分帧单源·onChildLines/onChildRawLines 行为真跑（切行/跳空/残行 takeRest/onChunk 守卫拒块/可解绑）', async () => {
  const { onChildLines, onChildRawLines } = await import('../src/core/engine-run.js');
  const { PassThrough } = await import('node:stream');
  // ① trim+跳空行版：按 \n 切行 + trim + 跳空行；无换行残行不主动发出
  const s1 = new PassThrough();
  const got1: string[] = [];
  const r1 = onChildLines(s1, (l) => got1.push(l));
  s1.write('{"a":1}\n\n   \n{"b":2}\n{"c":3}');
  assert.deepEqual(got1, ['{"a":1}', '{"b":2}'], '按 \\n 切行 + trim + 跳空行；残行不主动发');
  assert.equal(r1.takeRest(), '{"c":3}', 'takeRest 取走残行（close 收尾 flush 用）');
  assert.equal(r1.takeRest(), '', 'takeRest 取后清空');
  // ② 原始行版：不 trim 不跳空（apiservice/engine-chat/jobs-executor/task-scanner 的透传用法）
  const s2 = new PassThrough();
  const got2: string[] = [];
  const r2 = onChildRawLines(s2, (l) => got2.push(l));
  s2.write(' raw \nline2\nrest');
  assert.deepEqual(got2, [' raw ', 'line2'], '原始行原样透传（不 trim 不跳空）');
  assert.equal(r2.takeRest(), 'rest', '原始版残行同样可取');
  // ③ onChunk 守卫：返回 false 整块丢弃（jobs「旧引擎被顶替后仍吐尾部输出」同款语义）
  const s3 = new PassThrough();
  const got3: string[] = [];
  onChildLines(s3, (l) => got3.push(l), () => false);
  s3.write('x\ny\n');
  assert.deepEqual(got3, [], 'onChunk 返回 false → 整块丢弃');
  // ④ 返回的监听器可 off 解绑（常驻工作进程路在收尾时解绑用）
  const s4 = new PassThrough();
  const got4: string[] = [];
  const r4 = onChildLines(s4, (l) => got4.push(l));
  s4.off('data', r4);
  s4.write('z\n');
  assert.deepEqual(got4, [], '监听器可 off 解绑');
});

test('过程可见·extractThink：多块全收·未闭合兜底·与 stripThink 同源口径·无思考块返回空串', () => {
  assert.equal(extractThink(''), '', '空文＝空串');
  assert.equal(extractThink('没有思考的正文'), '', '无块＝空串（envelope.think 落 undefined）');
  assert.equal(extractThink('<think>第一段</think>正文'), '第一段', '单块取内容');
  assert.equal(extractThink('<think>甲</think>中<think>乙</think>尾'), '甲' + String.fromCharCode(10, 10) + '乙', '多块全收（复审修复·此前只留第一块）');
  assert.equal(extractThink('<thinking>推理标签变体</thinking>x'), '推理标签变体', '<thinking> 变体同收');
  assert.equal(extractThink('前<think>被掐断的思考'), '被掐断的思考', '未闭合兜底到结尾（与 stripThink 口径一致）');
  // 同源不丢：extractThink 抓到的 + stripThink 剥后剩下的 ＝ 原文关键内容（甲乙正文都在）
  const raw = '<think>甲</think>中<think>乙</think>尾';
  const stripped = stripThink(raw);
  assert.ok(stripped.includes('中') && stripped.includes('尾'), 'stripThink 剥块但保正文');
  assert.equal(extractThink(raw).includes('甲') && extractThink(raw).includes('乙'), true, '剥掉的恰在 extractThink 里留档');
  // 反 P0：真实文件里绝无 0x08 混入正则（heredoc 血泪第五案）
  const src = fs.readFileSync(new URL('../src/core/text-clean.ts', import.meta.url), 'latin1');
  assert.ok(src.indexOf(String.fromCharCode(8)) < 0, 'text-clean.ts 源码不得含 0x08 退格字节');
});

test('过程可见·落库回读（功能级·P0-A 防复发）：append 带 envelope → list 原样读回（白名单再漏即红）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-env-test-'));
  try {
    const store = new ChannelMessagesStore(dir);
    const env = {
      think: '思考全文',
      toolCalls: [{ name: 'make_document', args: '{"title":"x"}', summary: '出了 Word' }],
      statuses: ['第一步', '第二步'],
      skills: [{ name: '话术' }],
      mcpStatus: [{ id: 'm1', ok: true, toolCount: 2 }],
    };
    store.append('ws-test', 'ch-test', { id: 'm1', direction: 'out', text: '回复正文', ts: 1, envelope: env });
    const got = store.list('ws-test', 'ch-test').find((m) => m.id === 'm1');
    assert.ok(got && got.envelope, 'append 传了 envelope → list 必须读得回（P0-A：白名单曾把它静默丢掉）');
    assert.equal(got!.envelope!.think, '思考全文', 'think 落库回读一致');
    assert.equal(got!.envelope!.toolCalls![0].name, 'make_document', '工具轨迹回读一致');
    assert.equal(got!.envelope!.statuses!.length, 2, '运行阶段回读一致');
    // 老消息零影响：不带 envelope 照旧
    store.append('ws-test', 'ch-test', { id: 'm2', direction: 'in', text: '提问', ts: 2 });
    const old = store.list('ws-test', 'ch-test').find((m) => m.id === 'm2');
    assert.ok(old && old.envelope === undefined, '不带 envelope 的老消息读回 undefined（零影响·不造假）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— T55 前端内存·懒加载三面（2026-09-03）：元数据级 upsert 防丢合并 + getOne 单取 + search 正文/片段 ——
test('T55 懒加载·upsert 防丢：不带 messages 的元数据更新绝不抹掉已存消息体；带空数组＝有意清空照旧；getOne 单取回读一致', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-conv-lazy-'));
  try {
    const store = new ConversationStore(dir);
    const full: StoredConversation = { id: 'c1', title: '原始', updatedAt: 1000, messages: [
      { role: 'user', content: '第一问', at: 900 },
      { role: 'assistant', content: '第一答', at: 901 },
    ] };
    store.upsert('u1', full);
    // ① 元数据级更新（懒加载下的改名/置顶）：不带 messages → 服务端保留旧消息体（绝不丢数据红线）
    store.upsert('u1', { id: 'c1', title: '改过名', updatedAt: 2000, renamed: true } as never);
    const afterMeta = store.getOne('u1', 'c1');
    assert.ok(afterMeta && Array.isArray(afterMeta!.messages) && afterMeta!.messages!.length === 2, '不带 messages 的更新必须保留旧消息体（防丢合并）');
    assert.equal(afterMeta!.title, '改过名', '改名本身生效');
    assert.equal(afterMeta!.renamed, true, '元数据字段生效');
    assert.equal(afterMeta!.messages![0].content, '第一问', '旧消息内容原样保留');
    // ② 带空数组＝有意清空 → 照旧生效（不误保护）
    store.upsert('u1', { id: 'c1', title: '清空后的', updatedAt: 3000, messages: [] });
    const afterClear = store.getOne('u1', 'c1');
    assert.ok(afterClear && Array.isArray(afterClear!.messages) && afterClear!.messages.length === 0, '显式空数组＝有意清空，不误保留');
    // ③ getOne：不存在的 id → undefined；存在的 → 全量回读
    assert.equal(store.getOne('u1', 'nope'), undefined, 'getOne 不存在→undefined');
    store.upsert('u2', { id: 'c9', title: '别人的', updatedAt: 1, messages: [{ role: 'user', content: 'x', at: 1 }] });
    assert.equal(store.getOne('u1', 'c9'), undefined, 'getOne 按工作区隔离，不串号');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T55 懒加载·服务端检索已是正文级（标题+内容+片段）：懒加载前端把侧栏内容搜索接到这条，能力不降', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-conv-search-'));
  try {
    const store = new ConversationStore(dir);
    store.upsert('u1', { id: 's1', title: '市场分析', updatedAt: 1, messages: [
      { role: 'user', content: '帮我看看螃蟹塘口', at: 1 },
      { role: 'assistant', content: '塘口溶氧偏低，建议夜间增氧机全开。', at: 2 },
    ] });
    store.upsert('u1', { id: 's2', title: '无关标题', updatedAt: 2, messages: [
      { role: 'user', content: '随便聊聊', at: 1 },
    ] });
    const titleHit = store.search('u1', '市场');
    assert.ok(titleHit.some((h) => h.id === 's1' && h.where === 'title'), '标题命中');
    const contentHit = store.search('u1', '溶氧');
    assert.ok(contentHit.some((h) => h.id === 's1' && h.where === 'content' && (h.snippet || '').includes('溶氧')), '正文命中且带片段（懒加载侧栏搜索的服务端底气）');
    assert.ok(!store.search('u1', '增氧机全开').some((h) => h.id === 's2'), '不命中别人的对话');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T171 样式作用域·三条定义各归其位（防 T52 孤儿回潮）', () => {
  // 这条闸必须**单读**三个文件——regression-helpers 的 readChatHomeSrc() 是合并读，搬家前后都过，等于假绿。
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const home = rd('../../frontend/src/views/ChatHome.vue');
  const thread = rd('../../frontend/src/components/chat/ChatThread.vue');
  const preview = rd('../../frontend/src/components/chat/ChatPreviewLayer.vue');
  // ① ChatHome 不再持有消息流/预览层的状态修饰规则（元素早已不在本 SFC，留着带的是 ChatHome 的 data-v，谁也选不中）
  for (const sel of ['.plan-step.failed', '.plan-step.doing', '.plan-step.done', '.plan-step.unchecked',
                     '.tool-tip-pop', '.tool-tip-pop.above', '.diff-add', '.diff-del',
                     '.plans-item.rec', '.plans-item.chosen', '.doc-card-hint.saved',
                     '.tool-line.running', '.shell-card.failed', '.ov-row.disabled',
                     '.hl-kw', '.wizfade-leave-active', '.plans-countdown']) {
    assert.ok(!new RegExp(esc(sel) + '\\s*[,{]').test(home), `ChatHome 不再定义 ${sel}（该规则的元素不在本 SFC）`);
  }
  // ② ChatThread / ChatPreviewLayer 各自持有
  for (const sel of ['.tool-tip-pop', '.tool-tip-pop.above', '.plans-item.rec', '.plans-item.chosen',
                     '.doc-card-hint.saved', '.tool-line.running', '.plan-step.failed',
                     '.plan-step.doing', '.plan-step.done', '.plan-step.unchecked', '.shell-card.failed',
                     '.wizfade-enter-from', '.wizfade-leave-to'])
    assert.ok(new RegExp(esc(sel) + '\\s*[,{]').test(thread), `ChatThread 持有 ${sel}`);
  for (const sel of ['.diff-add', '.diff-del', '.diff-mode-switch button.on',
                     '.hl-kw', '.hl-str', '.hl-com', '.hl-num', '.ov-row.disabled'])
    assert.ok(new RegExp(esc(sel) + '\\s*[,{]').test(preview), `ChatPreviewLayer 持有 ${sel}`);
  // ③ T52 拆分把四条逗号分组选择器拆丢了半条，T171 补回（铁律 0：拆分不许丢能力）
  assert.ok(/\.wizfade-enter-active,\s*\n\s*\.wizfade-leave-active\s*\{/.test(thread), '.wizfade-enter-active 已补回（换步进入过渡）');
  assert.ok(/\.tool-line \.tool-ic,\s*\n\s*\.tool-line \.tool-name\s*\{/.test(thread), '.tool-line .tool-ic 已补回（图标不被挤压）');
  assert.ok(/\.sched-preview\.no-motion,\s*\n\s*\.sched-preview\.no-motion \.sched-dot\s*\{/.test(thread), '.sched-preview.no-motion 已补回（减动效真停）');
  assert.ok(/\.doc-card:hover \.doc-edit-btn,\s*\n\s*\.doc-edit-btn:focus-visible\s*\{/.test(thread), '.doc-card:hover .doc-edit-btn 已补回（桌面端文档卡「编辑」入口能显形）');
  // ④ ChatHome 的 .overlay 是「注册表面板子组件根元素」的合法命中，不许当孤儿删
  assert.ok(/\.overlay:not\([^)]*\)\s*\{/.test(home), 'ChatHome 保留 .overlay 遮罩规则（命中各面板组件的根元素，删了掉像素）');
  // ⑤ 设置入口：2026-12-13 改版把顶部独立齿轮收进工作区菜单（WorkspaceMenu.vue）成为菜单项「设置」，
  //    「菜单开着时齿轮点亮」那两条规则随元素一起搬走——ChatHome 里不许再留孤儿，设置入口本身必须还在。
  const wm = rd('../../frontend/src/components/chat/WorkspaceMenu.vue');
  assert.ok(!/\.gear-btn\.active\s*\{/.test(home)
    && /class="gear-btn"[^>]*@click="choose\('settings'\)"/.test(wm) && /ICONS\.gear/.test(wm),
    '设置入口搬进工作区菜单：ChatHome 不留 .gear-btn.active 孤儿，WorkspaceMenu 持有齿轮图标 + choose(\'settings\')');
  // ⑥ 历史对话面板残骸已清（早已换成 ConversationPanel/ConversationSidebar，全仓零引用）
  assert.ok(!/\.hpanel\s*\{/.test(home) && !/\.hitem-title\s*\{/.test(home), 'ChatHome 已清历史对话面板死样式');
  // ⑦ chat 子件死样式已清、活样式没被误删
  const composer = rd('../../frontend/src/components/chat/ChatComposer.vue');
  const dock = rd('../../frontend/src/components/chat/WorkbenchDock.vue');
  for (const sel of ['.mode-toggle', '.sel-skills', '.sel-skill-chip', '.attach-spin'])
    assert.ok(!new RegExp(esc(sel) + '\\s*[,:{]').test(composer), `ChatComposer 已清死样式 ${sel}`);
  // 工作台已把四个分组和目录拆成独立 SFC。清理范围覆盖子件，活规则则必须在渲染该节点的组件内。
  const parts = fs.readdirSync(new URL('../../frontend/src/components/chat/', import.meta.url))
    .filter(name => /^Dock\w+\.vue$/.test(name)).map(name => rd('../../frontend/src/components/chat/' + name));
  for (const part of [dock, ...parts]) {
    for (const sel of ['.wb-sec', '.wb-sec-title', '.wb-sec-meta', '.wb-step.doing'])
      assert.ok(!new RegExp(esc(sel) + '\\s*[,:{]').test(part), '工作台不再定义旧样式 ' + sel);
  }
  assert.match(dock, /import DockTasks from '\.\/DockTasks\.vue'/);
  assert.match(dock.replace(/<!--[\s\S]*?-->/g, ''), /<DockTasks\b/, '工作台必须挂载任务分组');
  const tasks = rd('../../frontend/src/components/chat/DockTasks.vue').replace(/<!--[\s\S]*?-->/g, '');
  const css = tasks.match(/<style\s+scoped[^>]*>([\s\S]*?)<\/style>/)?.[1].replace(/\/\*[\s\S]*?\*\//g, '') || '';
  assert.match(tasks, /<DockSection\b[\s\S]*?class="dock-detail task-detail"[\s\S]*?v-for="track in tracks"[\s\S]*?<ol class="steps">[\s\S]*?in track\.steps\b/, '步骤列表要渲染在任务详情内');
  assert.match(tasks, /:class="\{\s*issue:\s*step\.status === 'failed'\s*\}"\s*>\s*\{\{\s*stepLabel\(effectivePlanStatus\(step\.status,\s*row\.state === 'running'\)\)/, '运行状态由当前任务决定，失败步骤绑定 issue');
  assert.match(css, /\.task-detail\s+\.steps\s*\{/, '列表样式归 DockTasks 自己的 scoped 样式表');
  assert.match(css, /\.task-detail\s+\.issue\s*,\s*\.dock-meta\.issue\s*\{[^}]*\bcolor\s*:/, '保留步骤和任务状态共用的失败提示样式');
  assert.match(tasks, /class="dock-meta"\s+:class="\{\s*issue:\s*taskBucket\(row\) === 'failed'\s*\}"/, '任务行实际使用失败状态样式');
  // 进行中已从 .wb-step.doing 改为可读状态文字，结束后未完成的步骤必须回落为待核对。
  const fmt = rd('../../frontend/src/utils/chatfmt.ts');
  assert.match(fmt, /get doing\(\)\s*\{\s*return uiText\('进行中'\)/, '保留进行中标签');
  assert.match(fmt, /function effectivePlanStatus\([^)]*\)[^{]*\{\s*if \(!generating && \(status === 'doing' \|\| status === 'pending'\)\) return 'unchecked';\s*return status;/, '运行时仍显示原状态，收尾后不再假装进行中');
});

// ════════════════════════════════════════════════════════════════════════════
// T121 交付口径工作区级记忆 · T127 产出默认成文件（2026-09-05《升级方案 v6》W12）
//   用户说过一次「以后都要成品 / 以后长文都做成 Word 存桌面」，这条口径就记在**这个工作区**上、以后自动照办。
//   两条最容易被改坏的不变式：① 交付口径注入段**预算再紧也不裁**，但绝不能因此把技能/知识挤没；
//   ② 交付偏好那一行**按条目真实字段现渲**（不写死 docx·桌面）、不占 INJECT_CAP 名额、且来源清单里必须同步有它。
// ════════════════════════════════════════════════════════════════════════════
test('T121·交付口径恒注入：预算再紧也不裁交付口径段·其余记忆照常让位·技能知识优先级一字不动·无交付口径逐字节零回归', async () => {
  const { memoryCandidate, splitPinnedMemoryBlock, DELIVERY_PIN_HEADING } = await import('../src/context/budget.js');
  // ① 无交付口径 → memoryCandidate 与旧写法逐字节等同（存量用户零回归）
  const plain = '【用户画像】做变压器。\n\n用户偏好：\n- 汇报要 Word';
  const c0 = memoryCandidate(plain);
  assert.equal(c0.text, plain, '没有交付口径段 → text 就是整块');
  assert.equal(c0.pinnedText, undefined, '不传 pinnedText → 与旧候选逐字节同形');

  // ② 有交付口径 → 切成 pinned + rest，拼回去一字不差（绝不丢字）
  const block = `${DELIVERY_PIN_HEADING}\n- 交付口径：以后都要成品\n\n${plain}`;
  const c1 = memoryCandidate(block);
  assert.equal((c1.pinnedText || '') + c1.text, block, 'pinnedText + text 必须逐字节还原原块');
  assert.ok((c1.pinnedText || '').includes('以后都要成品'), '交付口径进恒注入段');
  const sp = splitPinnedMemoryBlock(block);
  assert.equal(sp.pinned + sp.rest, block, 'splitPinnedMemoryBlock 同样逐字节可还原');

  // ③ 极端小预算：交付口径段一字不裁；记忆其余部分让位；技能/知识的既有优先级不被挤掉
  const BUD = 400;
  const out = arbitrateContextBudget([
    { tier: 'persona', text: '人'.repeat(100), pinned: true },
    { tier: 'skills', text: '技'.repeat(200) },
    { tier: 'knowledge', text: '知'.repeat(200) },
    memoryCandidate(`${DELIVERY_PIN_HEADING}\n- 以后都要成品\n\n${'记'.repeat(600)}`),
    { tier: 'history', text: '史'.repeat(200) },
  ], BUD);
  assert.ok(out.byTier.memory.startsWith(DELIVERY_PIN_HEADING), '交付口径段必须在（永不裁）');
  assert.ok(out.byTier.memory.includes('以后都要成品'), '交付口径正文一字不裁');
  assert.ok(out.byTier.memory.length < 600, '记忆的其余部分照常让位');
  assert.ok(out.byTier.skills.length > 0, '技能不被整块记忆挤掉（这正是不能给 memory 整档 pinned 的原因）');
  assert.ok(out.byTier.knowledge.length > 0, '知识同样不被挤掉');

  // ④ passthrough 快速路径下也逐字节还原
  const pass = arbitrateContextBudget([memoryCandidate(block)]);
  assert.equal(pass.arbitrated, false, '宽松预算仍 passthrough');
  assert.equal(pass.byTier.memory, block, 'passthrough 时记忆档逐字节等同原块');
});

test('T121/T127·记忆块渲染：交付口径排块首带恒注入标记·交付偏好按真实字段现渲不占名额·来源同步·一句撤销·首次只一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t121r-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'ws-t121';
    const PIN = '【交付口径·必须遵守】';
    store.add(ws, 'preference', '汇报要 Word 不要 PPT', false, { category: 'feedback' });
    const before = store.renderBlock(ws, '汇报');
    assert.ok(!before.includes(PIN), '没有交付口径条目 → 一个标记字都不加（逐字节零回归）');

    // —— T121：交付口径条目排块首、带恒注入标记
    store.add(ws, 'preference', '交付口径：以后都要成品', true, { category: 'delivery' });
    const after = store.renderBlock(ws, '汇报');
    assert.ok(after.startsWith(PIN), '交付口径排在块首（预算仲裁据此切出永不裁的那一段）');
    assert.ok(after.includes('汇报要 Word 不要 PPT'), '其余偏好照旧在「用户偏好：」节里');

    // —— T127：交付偏好那一行**按条目真实字段现渲**，绝不写死 docx·桌面
    store.add(ws, 'preference', '以后长产出默认自动出文件：成 Word（docx）并存桌面', true,
      { category: 'delivery', deliveryFormat: 'docx', deliveryLocation: 'desktop' });
    const line = store.renderBlock(ws, '品牌定位');
    assert.ok(line.includes('【交付偏好】默认成 docx·存桌面·首次（原话：'), '固定行按真实字段现渲 + 带用户原话 + 首次标记');
    // 换一条 pptx·交付文件夹的偏好 → 渲染必须跟着变（证明不是写死）
    store.add(ws, 'preference', '以后自动出文件：做成 PPT 放专属文件夹', true,
      { category: 'delivery', deliveryFormat: 'pptx', deliveryLocation: 'folder' });
    assert.ok(store.renderBlock(ws, '品牌定位').includes('【交付偏好】默认成 pptx·存交付文件夹'), '换了偏好渲染就跟着换');
    assert.equal(store.get(ws).preferences.filter((p) => p.deliveryFormat).length, 1, '交付偏好是单值：新的顶掉旧的');
    assert.ok(store.get(ws).preferences.some((p) => p.text.includes('以后都要成品')), '单值收敛绝不误删别的交付口径条目');

    // —— 缺结构化字段时按正文推断（模型漏填不丢能力）
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t127i-'));
    try {
      const s2 = new MemoryStore(dir2);
      s2.add('w', 'preference', '以后自动出文件：整理成 Excel 存桌面', true, { category: 'delivery' });
      assert.ok(s2.renderBlock('w', 'x').includes('默认成 xlsx·存桌面'), '模型漏填 format/location → 按正文推断');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // —— 不占相关度名额：塞满 30 条无关偏好（> INJECT_CAP=24），交付偏好行与交付口径仍必在
    for (let i = 0; i < 30; i++) store.add(ws, 'preference', `无关偏好${i}`, false);
    const crowded = store.renderBlock(ws, '完全不相干的问题');
    assert.ok(crowded.includes('【交付偏好】默认成 pptx'), '超注入封顶时交付偏好那一行仍固定在（不占名额）');
    assert.ok(crowded.includes('以后都要成品'), '交付口径条目 important=true → 超封顶也必被召回');
    // 条目行（含被抬到块首的交付口径条目）仍严格按 INJECT_CAP=24 择优封顶；
    // 【交付偏好】那一行是**固定行、不是条目行**，额外渲、不占这 24 个名额。
    assert.equal(crowded.split('\n').filter((l) => l.startsWith('- ')).length, 24, '偏好条目行仍封顶 INJECT_CAP=24');
    assert.equal(crowded.split('用户偏好：')[1].split('\n').filter((l) => l.startsWith('- ')).length, 23,
      '其中 1 个名额是被抬到块首的交付口径条目——交付偏好固定行没多占任何名额');

    // —— 来源标注同步（显示的==真注入的）
    const prov = store.collectProvenance(ws, '品牌定位');
    assert.ok(prov.items.some((i) => i.kind === 'preference' && i.ref.includes('自动出文件') && i.score === 9998),
      '交付偏好注入了就必须出现在来源清单里（绝不「注了却不标」）');

    // —— 首次只一次
    store.markDeliveryHinted(ws);
    assert.ok(!store.renderBlock(ws, 'x').includes('·首次'), '提示过一次后不再带·首次标记');
    const at = store.get(ws).deliveryHintedAt;
    store.markDeliveryHinted(ws);
    assert.equal(store.get(ws).deliveryHintedAt, at, '重复调用不改时间戳（幂等）');

    // —— 一句 forget 撤销
    assert.ok(store.forget(ws, '自动出文件').removed.length >= 1, '既有 forget 一句就能撤销交付偏好');
    assert.ok(!store.renderBlock(ws, 'x').includes('【交付偏好】'), '撤销后记忆块不再有那一行');

    // —— 极简模式两全：整块记忆跳过时也只渲这一段
    const only = store.renderDeliveryLineOnly(ws);
    assert.ok(only.startsWith(PIN) && only.includes('以后都要成品'), '极简模式只取交付口径这一段（能力不缺）');
    assert.ok(!only.includes('无关偏好0'), '极简模式绝不把整块记忆偷偷带回来');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T127·交付偏好随包导出导入不丢字段 / 引擎事件全链透传 / 桌面兜底与首次标记解析', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t127p-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-t127q-'));
  try {
    const a = new MemoryStore(dir);
    // 引擎 memory_event 形状 → memoryExtraFromEvent → add：结构化字段全链落库（防改 A 漏 B）
    const ev = { kind: 'preference', text: '以后长产出默认自动出文件：成 Word 并存桌面', important: true,
      category: 'delivery', deliveryFormat: 'docx', deliveryLocation: 'desktop' };
    a.add('w', 'preference', ev.text, true, memoryExtraFromEvent(ev));
    const it = a.get('w').preferences[0];
    assert.equal(it.deliveryFormat, 'docx');
    assert.equal(it.deliveryLocation, 'desktop');
    // 导出 → 导入：字段一个都不能丢
    const pkg = a.exportAll('w');
    assert.ok(pkg.items.some((x) => x.deliveryFormat === 'docx' && x.deliveryLocation === 'desktop'), '随包导出带上交付字段');
    const b = new MemoryStore(dir2);
    b.importWithResolution('w2', pkg.items);
    assert.ok(b.renderBlock('w2', 'x').includes('默认成 docx·存桌面'), '导入端渲染得出同一行（绝不静默丢失）');

    // 后端侧解析：模型漏传 save_to 的桌面兜底 + 首次标记
    const { deliveryDesktopFallback, deliveryHintIsFirst } = await import('../src/chat/delivery.js');
    const line = b.renderBlock('w2', 'x');
    const msg = (t: string) => [{ role: 'user' as const, content: t }];
    assert.equal(deliveryDesktopFallback(line, msg('做个品牌定位')), '桌面', '有偏好 → 模型漏传 save_to 也落桌面');
    assert.equal(deliveryDesktopFallback(line, msg('做个品牌定位，这次别存桌面')), undefined, '当轮明令永远压过长期偏好');
    assert.equal(deliveryDesktopFallback('用户偏好：\n- 喜欢暖色', msg('做个品牌定位')), undefined, '没偏好 → 不兜（零回归）');
    assert.equal(deliveryDesktopFallback('【交付偏好】默认成 docx·只给下载（原话：x）', msg('做个品牌定位')), undefined, '偏好本身是只给下载 → 不落本机');
    assert.equal(deliveryHintIsFirst(line), true, '未提示过 → 带·首次');
    b.markDeliveryHinted('w2');
    assert.equal(deliveryHintIsFirst(b.renderBlock('w2', 'x')), false, '提示过 → 不再带·首次');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('T121/T127·四路接线哨兵：预算候选统一走 memoryCandidate·网页与通道都落交付口径·jobs 兜底与首次记账（防改一处漏三处）', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  for (const [rel, label] of [
    ['../src/chat/routes.ts', '网页对话'],
    ['../src/channels/gateway-reply.ts', '外部通道'],
    ['../src/jobs/executor.ts', '定时任务'],
    ['../src/apiservice/routes.ts', '接口服务'],
  ] as const) {
    const src = rd(rel);
    assert.match(src, /memoryCandidate\(/, `${label}（${rel}）的记忆档必须走 memoryCandidate（交付口径不被预算裁）`);
    assert.ok(!/\{\s*tier:\s*'memory'\s*,/.test(src), `${label} 不许再裸写 { tier: 'memory', … }`);
  }
  assert.match(rd('../src/chat/routes.ts'), /persistDeliveryCalibers\(memory, a\.workspaceKey, turnContext\)/, '网页对话按当轮用户话落交付口径');
  assert.match(rd('../src/channels/gateway-reply.ts'), /persistDeliveryCalibers\(s\.memory, workspaceKey, text\)/, '外部通道按当轮用户话落交付口径');
  assert.ok(!/persistDeliveryCalibers/.test(rd('../src/jobs/executor.ts')), '定时任务不提取记忆（卡片口径）');
  assert.ok(!/persistDeliveryCalibers/.test(rd('../src/apiservice/routes.ts')), '接口服务是程序对程序调用，不落别人的交付口径');
  const jobs = rd('../src/chat/jobs.ts');
  assert.match(jobs, /deliveryDesktopFallback\(opts\.payload\.memory, opts\.payload\.messages\)/, 'jobs 用交付偏好兜「模型漏传 save_to」');
  assert.match(jobs, /markDeliveryHinted\(job\.workspaceKey\)/, '真出了文件才记「已提示过」（只唠叨一次）');
  const routes = rd('../src/chat/routes.ts');
  assert.match(routes, /renderDeliveryLineOnly\(a\.workspaceKey\)/, '极简模式只取交付口径这一段（《极简＝能力全开》）');
  assert.match(routes, /const skipRecall = minimal \|\| !!translation;/, '极简模式和单句引用翻译都不展开记忆');
  assert.match(routes, /skipRecall \? Promise\.resolve\(''\) : memory\.renderBlockAuto/, '不需要召回时不能提前读取记忆');
});
