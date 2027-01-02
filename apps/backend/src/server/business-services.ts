// 这是启动时暂不需要的业务模块。统一在挂好健康检查和鉴权后再加载，避免首屏等待所有通道和任务模块。
export { createAuthRouter } from '../auth/routes.js';
export { SuggestionStore } from '../home/suggestions.js';
export { ModelStore } from '../models/store.js';
export { createChatRouter } from '../chat/routes.js';
export { resolveTaskOrigin } from '../media/task-origin.js';
// 实时旁观镜像（用户 2026-07-05）：把作业管理器**提升到这里创建、一处共享**——网页对话路由与定时任务执行器共用同一个，
//   定时任务到点在后台跑引擎时便能把过程"直播"进来、用户自己的网页端订阅旁观（否则两边各建一个、彼此看不见）。
export { ChatJobManager } from '../chat/jobs.js';
export { HarnessLessonStore } from '../harness/lessons.js';
export { planOrphanJournalPrune } from '../chat/journal-prune.js';
export { MemoryStore } from '../memory/store.js';
export { runConsolidation } from '../memory/consolidate.js'; // 记忆整并（2026-09-21·满了整并不淘汰）
export { DiscoverStore, runDiscovery, collectSamples } from '../skills/discover.js'; // 自动发现该存成技能的事（2026-09-21）
export { indexTextOf } from '../knowledge/chunk-core.js'; // 知识库向量正文＝标题前缀 + 正文（2026-09-21·上下文化切块·存量后台补建）
export { applyConsolidation } from '../memory/archive.js';
export { JobsStore } from '../jobs/store.js';
export { PendingDeliveryStore } from '../jobs/pending-delivery.js';
export { HarvestStore } from '../browser/harvest.js';
export { resolveJobWorkspace } from '../runtime/job-workspace.js'; // T105：作业→身份登记表（引擎带作业号回来时据此判采集仓/浏览器归谁）
export { JobScheduler } from '../jobs/scheduler.js';
export { ExecutionAttemptStore } from '../runtime/execution-attempt.js'; // RWR-D06：持久调度尝试
export { createJobExecutor, deliverJobFailure, resolveJobOutputRouting } from '../jobs/executor.js'; // T142：过期回投走与失败告知同一条路径
export { makeFactorySeeder } from '../seed/seeder.js';
export { SkillsStore, SKILL_LLM_TIMEOUT_MS } from '../skills/store.js';
export { persistJudgeStateTo } from '../skills/match-cache.js'; // 技能判定「连着慢」/ 熔断状态跨重启保留（2026-09-27）
export { refreshAllSubscribedSkills } from '../skills/subscriptions.js';
export { embed, embedWith, REMOTE_EMBED_QUERY_TIMEOUT_MS } from '../knowledge/embedder.js'; // embed＝本地固定嵌入（记忆近义去重固定用它·召回未配云端时回落它）；embedWith＝按源分发（记忆语义召回/技能匹配·向量档/知识库检索·可切云端向量模型）；REMOTE_EMBED_QUERY_TIMEOUT_MS＝交互查询侧收紧的远程嵌入超时（云端压慢不卡死对话这一轮）
export { modelKeyForRun, usernameForWorkspaceKey } from '../core/workspace-key.js'; // T131：工作区键口径单源（技能匹配取模型时的两全回落）
export { GroupChatStore } from '../groupchat/store.js';
export { GroupMessagesStore } from '../groupchat/messages-store.js';
export { BigDataStore } from '../bigdata/store.js';
export { ChannelsStore } from '../channels/store.js';
export { ChannelMessagesStore } from '../channels/messages-store.js';
export { WechatGateway, markdownToPlain } from '../channels/wechat-gateway.js';
export { DingtalkGateway } from '../channels/dingtalk-gateway.js';
export { WecomGateway } from '../channels/wecom-gateway.js';
export { FeishuGateway } from '../channels/feishu-gateway.js';
export { GatewayAccessStore } from '../channels/gateway-access.js';
// 定时任务→外部通道 主动推送/补发「产物」（图片/文件/视频→.mp4）的统一形状 + 入队引用类型（同一逻辑只留一处）。
export { channelProductCount } from '../channels/channel-products.js';
export { productsToQueueRefs as gwProductsToQueueRefs } from '../channels/gateway-common.js'; // ★T147：产物→队列 URL 引用收口公共件（与企微断线兜底同一处）
export { GatewayOutageWatch, setActiveOutageWatch } from '../gateways/outage-watch.js'; // 外部通道连续 10 分钟连不上就提醒、恢复即收回（2026-09-18）
export { PluginsStore } from '../plugins/store.js';
export { PresetStore } from '../plugins/presets.js'; // 插件预设（2026-10-18）
export { PanelPrefsStore } from '../prefs/panel-prefs.js'; // 面板开关的云端副本（2026-10-18）
export { ToolSettingsStore } from '../tools/store.js';
export { McpStore } from '../mcp/store.js';
export { KnowledgeStore } from '../knowledge/store.js';
export { KnowledgeFactStore } from '../knowledge/fact-store.js';
export { setKnowledgeFactStore } from '../knowledge/gateway.js';
export { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
export { UpdateChecker } from '../admin/update-check.js'; // 程序内检查更新（2026-09-22）
export { keyHealthStatus } from '../models/health-state.js';
export { seedDir } from '../seed/seeder.js';
export { resolveKbEmbedding } from '../knowledge/embedding-source.js';
export { rpaDataRoot } from '../rpa/data-root.js';
export { KbTaskStore } from '../kbtask/store.js';
export { KbTaskManager } from '../kbtask/executor.js';
export { ChatlogTaskStore } from '../chatlog/store.js';
export { ChatlogTaskManager } from '../chatlog/executor.js';
export { MaterialsTaskStore } from '../materials/store.js';
export { MaterialsTaskManager } from '../materials/executor.js';
export { KbCompileTaskStore } from '../kbcompile/store.js';
export { KbCompileTaskManager } from '../kbcompile/executor.js';
export { StudioJobsStore, StudioJobsManager } from '../studio/jobs.js';
export { StudioProjectStore } from '../studio/projects.js';
export { StudioAuditStore } from '../studio/audit.js';
export { UploadStagingStore } from '../uploads/staging.js';
export { LogsStore } from '../logs/store.js';
export { tickBackup, setBackupNotifier } from '../admin/backup-scheduler.js'; // T96：每日自动备份看护
export { UsageStore } from '../usage/store.js';
export { CustomerStore } from '../customers/store.js';
export { createMediaGuard, mediaGoneFallback } from '../media/guard.js';
export { registerMediaOwnerDirectory } from '../media/access.js';
export { CleanupStore } from '../cleanup/store.js';
export { createCleanupRouter } from '../cleanup/routes.js';
export { OutputStore } from '../chat/outputs.js';
export { ConversationStore } from '../chat/conversations.js';
export { ScheduledInbox } from '../chat/scheduled-inbox.js';
// 后台媒体任务（当前只有 3D）：台账持久化 + 扫描器（用户 2026-07-10「耗时较长的 3D 任务→后台好了自动发回窗口」）。
export { MediaTaskStore } from '../media/task-store.js';
export { MediaTaskScanner } from '../media/task-scanner.js';
