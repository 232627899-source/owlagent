/**
 * 引擎对话驱动族（2026-08-30 从 wechat-gateway.ts 等价拆出·消除 gateway-reply ↔ wechat-gateway 循环互引）：
 * build*Gen（五类生成模型连接：图像/视频/三维/音乐/语音）+ EngineFile/EngineChatResult（引擎产出形状）+
 * spawnEngineChat（子进程驱动·stdout 事件逐类收集）+ runEngineChat（公平并发闸 + 瞬时失败自动整轮重试）。
 * 微信/企微/飞书/钉钉/QQ 全部外部通道共用这一份；wechat-gateway 原样再导出（既有消费方 import 路径零变化）。
 * 逐行未改，只换了文件住址与日志器名。
 */
import { spawn } from 'node:child_process';
import { createLogger } from '../core/logger.js';
import { newTraceId } from '../core/trace.js'; // 一次调用的关联 id（2026-10-18 A2：通道这条路没有作业 id）
import { stripThink, extractThink } from '../core/text-clean.js';
import { GateAbortedError, sharedEngineGate, withFairSlot } from '../core/fair-gate.js';
import { enterInflight } from '../runtime/inflight.js'; // T94：关停要等这条回复到检查点
import { trackEngineChild } from '../runtime/engine-pids.js'; // T94：引擎子进程 pid 台账
import { startEngineNoProgressWatchdog } from '../core/no-progress.js'; // P1-2：零输出看门狗（防引擎挂死永占名额）
// engineCrashError：spawn 收尾诚实补错；engineSpawnConfig/conversationWorkspaceRoot：进程配置与按联系人隔离的工作区根。
import { preventsRoundRetry, engineCrashError, engineSpawnConfig, conversationWorkspaceRoot, onChildRawLines, stopEngineTree } from '../core/engine-run.js';
import { localModelName } from '../models/local-deploy.js'; // 部署本地模型：事件里的模型名归一（登记在 core impl 做）
import type { MemoryExtra } from '../memory/store.js';
import { memoryExtraFromEvent } from '../memory/store.js';
import { UsageAcc, parseUsageEvent, mergeUsageBits, type UsageRecordBits } from '../chat/usage-collect.js';
import { openStepsOfPlan, withContinuation, serverContinuationText } from '../chat/auto-continue.js';
import { mergeChatRounds } from './engine-merge.js'; // 2026-10-21：通道侧计划没做完就自动再跑一轮 // T146：模型调用维度台账（六面共用一把尺）

const log = createLogger('engine-chat');

/** 引擎产出的文件事件（make_document / docgen 等）：b64 为文件字节的 base64。 */
export interface EngineFile {
  name?: string;
  mime?: string;
  ext?: string;
  b64?: string;
  /** ★T144·成品正文（去 Markdown 记号）：引擎在出文件的同一处带出，供通道下一轮「文档回挂」直接当文本块用。 */
  textPreview?: string;
  /** 引擎侧按 OWLAGENT_PRODUCT_TEXT_PREVIEW 截过 → 回挂改走读盘抽全文（拿到的比内联更多，绝不少字）。 */
  textTruncated?: boolean;
}

/** 引擎一次 chat 的产出：正文 + 文件数组 + 图片数组（base64 或 http url）+ 可选错误。 */
export interface EngineChatResult {
  text: string;
  files: EngineFile[];
  /** 每个元素为图片：要么 {b64,mime}，要么 {url}（见 image.py）。 */
  images: Array<{ b64?: string; mime?: string; url?: string }>;
  /** 本轮引擎做出的视频（make_video 工具）：{b64,mime}。通道侧作 .mp4 文件交付（复用文件直发路径）。 */
  videos?: Array<{ b64?: string; mime?: string; url?: string }>;
  /** 本轮引擎要回写的长期记忆条目（remember 工具）——微信路径同网页端持久化（自我进化）。 */
  memories?: Array<{ kind: 'fact' | 'preference'; text: string; important: boolean } & MemoryExtra>;
  /** 本轮引擎要覆盖更新的用户画像（update_profile 工具）。 */
  profile?: string;
  /** 记忆六·本轮引擎要求「忘记」的查询串（forget 工具）——外部通道里说"别再记着X"也真删，与网页端同口径。 */
  forgets?: string[];
  /** 本轮引擎要登记的定时任务（create_scheduled_task 工具）——外部通道里说"每天X点做Y"也能真落库到调度器。 */
  schedules?: Array<{ name?: string; schedule?: string; prompt?: string; output?: string }>;
  /** 本轮引擎要登记的技能（create_skill 工具）——外部通道里说"把这套做法存成技能"也能真落库到该用户技能库。 */
  skillWrites?: Array<{ name?: string; prompt?: string; category?: string; description?: string }>;
  /** 本轮引擎连每个 MCP server 的状态（连上+工具数 / 失败+原因）——外部通道用 MCP 时也回写面板，诚实展示连没连上。 */
  mcpStatus?: Array<{ id?: string; ok?: boolean; toolCount?: number; error?: string }>;
  /** ★过程可见（2026-08-27 用户「外部通道要有对话窗口的全部能力」）：深度思考过程全文（从正文内联 <think> 剥出前留存）。 */
  think?: string;
  /** ★过程可见：本轮工具调用轨迹（name+args 开始 / tool_result 带 summary）。 */
  toolCalls?: Array<{ name: string; args?: unknown; summary?: string }>;
  /** ★过程可见：本轮运行阶段进度（status 事件原文·尾部截留）。 */
  statuses?: string[];
  error?: string;
  /** T146 模型调用维度台账：本轮（含工具往返各轮、回退换家轮、**瞬时失败重试的每一轮**）token/首字/回退跳数的累加结果。
   *  引擎没吐 usage 事件时为 undefined → 记账退回字符口径（老行为逐字节一致）。 */
  usage?: UsageRecordBits;
  /** 失败是否「瞬时类」（用户 2026-08-12「API 不稳定任务就失败」）：网络断/超时/5xx/限流/挂死＝true——
   *  runEngineChat 据此自动整轮重试（通道回复只在最后统一发出，重试绝不重复回消息）；鉴权/参数/地区类＝false（重试无意义）。 */
  transient?: boolean;
  /** ★被用户停止（2026-08-28·与主对话停止键同款）：网页「停止」杀了引擎子进程——已生成的部分内容照常保留（text/files），
   *  error 为空（不是失败）、不再自动重试；消费者据此诚实收尾（别发「抱歉没生成」的致歉）。 */
  aborted?: boolean;
  /** ★联网来源（2026-08-29 第十四轮·模块H）：引擎 web_search/web_fetch 命中时实时 emit 的来源 URL——
   *  与 core impl 采集的本地三类（mem/kb/skill）合并进 envelope.sources。 */
  sources?: Array<{ source: string; ref: string; score?: number; title?: string; note?: string }>;
  /** ★方案选择卡（2026-08-29 第十六轮·propose_plans）：引擎 plans 事件（steps[{question,items[{title,detail}],recommended}]）——
   *  通道网页端渲染编号卡点选即答（点选=发编号·与 IM 端打数字同语义）；无人值守不做倒计时（不替用户做主）。 */
  plans?: { question?: string; steps: Array<{ question?: string; items: Array<{ title: string; detail?: string }>; recommended?: number }> };
  /** ★任务计划卡（与主对话 jobs 同款）：最后一条 coding_plan 快照；通道侧据此判断「计划没做完」并自动再跑一轮。 */
  codingPlan?: { kind?: string; steps: Array<{ text: string; status: string; note?: string }> };
  /** ★知识入库（2026-08-29 第十七轮·接收器漏网收口）：AI 把整理结果存入知识库（用户确认后）——core impl 据此真落库+向量索引（与主对话 jobs 同语义）。 */
  knowledgeWrites?: Array<{ id?: string; title: string; content: string; tags?: string[]; source?: string; supersedes?: string }>;
  /** ★待办管理（第十七轮）：AI 增/完成/删待办（manage_todo）——core impl 据此落定时任务·手动项（与主对话同语义）。 */
  todos?: Array<{ action: 'add' | 'done' | 'remove'; text: string }>;
  /** ★知识库整理任务（第十八轮）：AI 从对话启动「文件夹批量整理→知识库」后台长任务——core impl 据此开跑（与主对话同语义）。 */
  kbTaskStarts?: Array<{ folder: string; kbTitle: string; focus?: string; targetWords?: string }>;
  /** ★大数据调用（第十八轮）：真发生的计费调用/结果缓存——core impl 记统计+写缓存。 */
  bigdataCalls?: Array<{ capability?: string; cacheKey?: string; cacheType?: string; cacheLabel?: string; cacheData?: unknown }>;
  /** 部署本地模型（2026-09-18·与网页对话同语义）：本轮 AI 用 Ollama 拉取完成的模型名——core impl 据此登记进本工作区模型列表（models/local-deploy.ts）。 */
  localModels?: string[];
  /** 中止整理任务（2026-09-18·与网页对话同语义）：本轮 AI 应用户「别整理了」发出的中止——core impl 据此真去停（kbtask/cancel-active.ts）。 */
  kbTaskCancel?: boolean;
}

export function normalizeKnowledgeWrite(
  kv: { id?: unknown; title?: unknown; content?: unknown; tags?: unknown; source?: unknown; supersedes?: unknown },
): NonNullable<EngineChatResult['knowledgeWrites']>[number] | null {
  const title = String(kv.title ?? '').slice(0, 200);
  const content = typeof kv.content === 'string' ? kv.content : String(kv.content ?? '');
  if (!title || !content) return null;
  return {
    title,
    content,
    ...(Array.isArray(kv.tags) ? { tags: kv.tags.filter((t): t is string => typeof t === 'string').slice(0, 10) } : {}),
    ...(typeof kv.source === 'string' ? { source: kv.source.slice(0, 100) } : {}),
    ...(typeof kv.supersedes === 'string' && kv.supersedes ? { supersedes: kv.supersedes.slice(0, 80) } : {}),
    ...(typeof kv.id === 'string' && kv.id ? { id: kv.id.slice(0, 40) } : {}),
  };
}

/**
 * 跑一次引擎 chat：stdin 喂 payload，stdout 按行收事件。
 *  - delta.text 累积为正文；
 *  - file 事件（{name,mime,ext,b64}）收进 files；
 *  - image 事件（{images:[{b64,mime}|{url}]}）的元素并进 images。
 * status/tool/tool_result/memory/done 忽略（不回发）。
 */
function spawnEngineChat(
  payload: unknown,
  onProgress?: (text: string) => void,
  convKey?: string,
  feeder?: import('./progress.js').LiveFeeder,
): Promise<EngineChatResult> {
  return new Promise((settle) => {
    // T146：本轮每次模型调用的 token/首字/回退跳数逐条累加；不管走哪条收尾路径（成功/崩溃/被停/写入失败），
    //   这一轮真烧掉的 token 都随结果带出去记账——失败轮同样花了钱，漏记就是少算钱。
    //   引擎没吐 usage 时 usageAcc.any 恒 false → 结果里压根没有 usage 键＝老行为逐字节一致。
    //   ★刻意在这里把 resolve 收成唯一出口（下面四条收尾路径的 resolve({…}) 写法一字未动）。
    const usageAcc = new UsageAcc();
    // 2026-10-18：这次调用的关联 id——通道与对外接口没有作业 id，用户报「这条回复不对」时只能靠时间戳翻日志。
    const traceId = newTraceId('ch');
    const startedAt = Date.now();
    const resolve = (r: EngineChatResult): void => {
      log.info(
        `[${traceId}] 通道对话收尾：${r.error ? '失败（' + String(r.error).slice(0, 80) + '）' : '正常'} · ${r.text ? r.text.length : 0} 字 · ${Date.now() - startedAt}ms`,
      );
      settle(usageAcc.any ? { ...r, usage: usageAcc.toRecord() } : r);
    };
    const { engineDir, py, childEnv } = engineSpawnConfig();
    // 按联系人隔离工作区：本联系人的草稿只落在自己私有目录、兜底取稿也只在这里找（防跨对话串档）。
    //   不传 convKey 的旧调用方（钉钉/飞书/企微网关等）行为完全不变——仍回落引擎默认工作区，受引擎侧护栏兜底。
    if (convKey) {
      const root = conversationWorkspaceRoot(childEnv, convKey);
      if (root) childEnv.OWLAGENT_FS_ROOT = root;
    }
    childEnv.OWLAGENT_TRACE_ID = traceId; // 引擎侧将来要记也认这个（当前只用于后端日志对齐）
    const child = spawn(py, ['-m', 'owlagent_engine.cli', 'chat'], {
      cwd: engineDir,
      env: childEnv,
      windowsHide: true,
    });
    trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    // ★P1-2 零输出看门狗（2026-10-18 审查）：本条 Promise 只有 close/error 会 settle——引擎若挂在一次永不返回的调用上，
    //   settle 永不发生、runEngineChat 的 finally 也就永不归还 sharedEngineGate 名额；池满后网页对话/定时任务一起饿死。
    //   口径是「零输出」不是「跑得久」：任何 stdout 行都算活动（onLine 里 touch），正常长任务绝不误杀。
    const watchdog = startEngineNoProgressWatchdog(() => {
      error = '引擎长时间没有新进展，已停止这次回复。请先核对已完成的操作。';
      stopEngineTree(child); // 连它拉起的 ffmpeg 一起停；先结束父进程再找子孙，在 Windows 上就找不到了
    });
    // ★停止键（2026-08-28）：把「杀本子进程」登记进 feeder 的停止槽位——网页「停止」点了即杀、立即释放算力；
    //   子进程收尾（close/error）即注销（自动重试换新进程时由新一轮 spawn 重新登记）。
    feeder?.arm(() => stopEngineTree(child));
    let text = '';
    let error: string | undefined;
    let effects = false;
    let completed = false;
    let errorTransient = false;  // 失败是否瞬时类（引擎 error 事件带 transient 字段；挂死退出码 75 也算）
    const files: EngineFile[] = [];
    const images: Array<{ b64?: string; mime?: string; url?: string }> = [];
    const videos: Array<{ b64?: string; mime?: string; url?: string }> = [];
    const memories: Array<{ kind: 'fact' | 'preference'; text: string; important: boolean } & MemoryExtra> = [];
    const forgets: string[] = []; // 记忆六·本轮引擎发出的「忘记」查询串（memory_forget 事件）
    const schedules: Array<{ name?: string; schedule?: string; prompt?: string; output?: string }> = [];
    const skillWrites: Array<{ name?: string; prompt?: string; category?: string; description?: string }> = [];
    const mcpStatus: Array<{ id?: string; ok?: boolean; toolCount?: number; error?: string }> = [];
    const toolCalls: Array<{ name: string; args?: unknown; summary?: string }> = []; // ★过程可见：工具轨迹（tool 开始 / tool_result 摘要按名字就近配对）
    const statuses: string[] = []; // ★过程可见：运行阶段原文（尾部最多 60 条）
    const webSources: Array<{ source: string; ref: string; score?: number }> = []; // ★联网来源（第十四轮）：引擎 sources 事件（web 命中 URL）
    let plansData: { question?: string; steps: Array<{ question?: string; items: Array<{ title: string; detail?: string }>; recommended?: number }> } | undefined; // ★方案卡（第十六轮）：引擎 plans 事件
    let codingPlanData: { kind?: string; steps: Array<{ text: string; status: string; note?: string }> } | undefined; // ★任务计划卡（第二十一轮）：coding_plan 最新快照
    const knowledgeWrites: Array<{ id?: string; title: string; content: string; tags?: string[]; source?: string; supersedes?: string }> = []; // ★知识入库（第十七轮）
    const todos: Array<{ action: 'add' | 'done' | 'remove'; text: string }> = []; // ★待办管理（第十七轮）
    const kbTaskStarts: Array<{ folder: string; kbTitle: string; focus?: string; targetWords?: string }> = []; // ★知识库整理（第十八轮）
    const bigdataCalls: Array<{ capability?: string; cacheKey?: string; cacheType?: string; cacheLabel?: string; cacheData?: unknown }> = []; // ★大数据调用（第十八轮）
    const localModels: string[] = []; // 部署本地模型（2026-09-18）：拉取完成的模型名，收尾交 core impl 登记
    let kbTaskCancel = false; // 中止整理任务（2026-09-18）：收尾交 core impl 真去停
    let profile: string | undefined;
    const onLine = (line: string): void => {
      const t = line.trim();
      if (!t) return;
      try {
        const ev = JSON.parse(t) as {
          type?: string;
          text?: string;
          error?: string;
          transient?: boolean;
          name?: string;
          mime?: string;
          ext?: string;
          b64?: string;
          text_preview?: string; // ★T144：文件事件随带的成品正文（去记号）
          text_truncated?: boolean; // 引擎侧按环境上限截过 → 后端改走读盘抽全文
          kind?: string;
          important?: boolean;
          images?: Array<{ b64?: string; mime?: string; url?: string }>;
          video?: { b64?: string; mime?: string; url?: string };
          schedule?: string;
          prompt?: string;
          output?: string;
          category?: string;
          rationale?: string;
          appliesWhen?: string;
          description?: string;
          id?: string;
          ok?: boolean;
          toolCount?: number;
          query?: string;
          summary?: string; // ★过程可见：tool_result 事件的结果摘要
        };
        if (!ev?.type) return;
        watchdog.touch();
        if (ev.type === 'done') { completed = true; return; }
        if (preventsRoundRetry(ev)) effects = true;
        if (ev.type === 'delta' && ev.text) { text += ev.text; feeder?.delta(ev.text); }
        // 快通道升级重跑（2026-09-18·外部通道接快通道）：引擎发 turn_reset＝本轮已发的正文作废、马上用完整功能重来——
        //   收着的半截话清掉（回复是整轮收完才发，所以对面只会收到重跑后的完整答复），网页端直播同步清空。
        else if (ev.type === 'turn_reset') { text = ''; feeder?.resetText(); }
        // T146 模型调用记账事件：纯服务端信号——只累进账本，不进正文/产物/进度/错误任何判定，也不转发给真人。
        else if (ev.type === 'usage') { usageAcc.add(parseUsageEvent(ev)); }
        else if (ev.type === 'status' && ev.text) { onProgress?.(ev.text); statuses.push(ev.text); feeder?.status(ev.text); if (statuses.length > 60) statuses.shift(); } // 阶段进度→上层节流转发微信＋留痕（★过程可见）
        else if (ev.type === 'selfcheck' && ev.text) { statuses.push(ev.text); if (statuses.length > 60) statuses.shift(); } // 套话清理的自查说明（2026-09-26）：只挂在网页端这条记录上给主人看，不转发、不进发给对方的正文
        else if (ev.type === 'tool' && ev.name) { toolCalls.push({ name: ev.name, args: (ev as { args?: unknown }).args }); feeder?.tool(ev.name, (ev as { args?: unknown }).args); } // ★过程可见：开始调用某工具
        else if (ev.type === 'tool_result' && ev.name) { const hit = toolCalls.find((t) => t.name === ev.name && !t.summary); if (hit) hit.summary = ev.summary; else toolCalls.push({ name: ev.name, summary: ev.summary }); feeder?.toolResult(ev.name, ev.summary); } // FIFO 正序配对（同名多轮不错位·复审修复） // ★过程可见：工具结果摘要就近配对
        else if (ev.type === 'recoverable_restart') {
          // 单次模型调用越过 300s 墙钟挂死（用户 2026-08-12「API 不稳定任务就失败」）：引擎发此事件并以退出码 75 退出——
          //   回复只在最后统一发出，整轮重试安全：记成瞬时失败，交 runEngineChat 自动重试。
          error = (ev.error || '模型调用挂死，需整轮重跑').slice(0, 300);
          errorTransient = true;
        }
        else if (ev.type === 'coding_plan' && Array.isArray((ev as { steps?: unknown }).steps)) {
          // ★任务计划卡（第二十一轮·与主对话 jobs 同款取最新快照）：AI 报计划/推进/收尾都发新快照——留最后一条即全程。
          const pv = ev as { steps?: unknown; kind?: unknown };
          const steps = (Array.isArray(pv.steps) ? pv.steps : []).slice(0, 12).map((st) => {
            const x = (st && typeof st === 'object' ? st : {}) as { text?: unknown; status?: unknown; note?: unknown };
            return {
              text: String(x.text || '').slice(0, 200),
              status: String(x.status || 'pending').slice(0, 12),
              ...(typeof x.note === 'string' && x.note ? { note: x.note.slice(0, 300) } : {}),
            };
          }).filter((st) => st.text);
          if (steps.length) codingPlanData = { ...(typeof pv.kind === 'string' ? { kind: pv.kind.slice(0, 20) } : {}), steps };
        }
        else if (ev.type === 'knowledge') {
          // ★知识入库（第十七轮·与主对话 jobs 同语义）：AI 把整理结果存入知识库（用户确认后）——收齐由 core impl 落库+索引。
          const write = normalizeKnowledgeWrite(ev);
          if (write) knowledgeWrites.push(write);
        }
        else if (ev.type === 'todo' && (ev as { action?: unknown }).action && (ev as { text?: unknown }).text) {
          // ★待办管理（第十七轮·与主对话同语义）：manage_todo 增/完成/删——core impl 落定时任务·手动项。
          const tv = ev as { action?: unknown; text?: unknown };
          const act = tv.action === 'add' || tv.action === 'done' || tv.action === 'remove' ? tv.action : undefined;
          const txt = typeof tv.text === 'string' ? tv.text.trim() : '';
          if (act && txt) todos.push({ action: act, text: txt.slice(0, 500) });
        }
        else if (ev.type === 'kbtask_cancel') kbTaskCancel = true; // 「别整理了」（外部通道是用户自己接的·用户 9/18）
        else if (ev.type === 'local_model_deploy') {
          // 部署本地模型（2026-09-18）：此前这一面不接这个事件——模型拉下来了却不登记，工具还回「正在登记进模型列表」（假回执）。
          const m = localModelName((ev as { model?: unknown }).model);
          if (m) localModels.push(m);
        }
        else if (ev.type === 'kbtask_start' && (ev as { folder?: unknown }).folder && (ev as { kbTitle?: unknown }).kbTitle) {
          // ★知识库整理任务（第十八轮·与主对话 jobs 同语义）：AI 从对话启动「文件夹批量整理→知识库」后台长任务。
          const kv = ev as { folder?: unknown; kbTitle?: unknown; focus?: unknown; targetWords?: unknown };
          kbTaskStarts.push({
            folder: String(kv.folder).slice(0, 500),
            kbTitle: String(kv.kbTitle).slice(0, 200),
            ...(typeof kv.focus === 'string' ? { focus: kv.focus.slice(0, 500) } : {}),
            ...(typeof kv.targetWords === 'string' ? { targetWords: kv.targetWords.slice(0, 50) } : {}),
          });
        }
        else if (ev.type === 'bigdata_call' && Array.isArray((ev as { calls?: unknown }).calls)) {
          // ★大数据调用（第十八轮·与主对话同语义）：真发生的计费调用/结果缓存——记统计+写缓存。
          // T124：批量查 50 家会产生最多 100 条（search + contacts 各一），旧的 slice(0,10) 会静默丢掉九成的
          // 计费统计与缓存写入（下次整批重查＝重复计费、还对不上账）。上限提到 400（＝2×单次上限 50 家 ×2 次调用 ×2 倍余量）；
          // 事件来自本产品自己的引擎、不是外部不可信输入，截断只有丢账损失、没有安全收益。
          // 对照：主对话路径 chat/jobs.ts 的同一循环本来就没截断——这份不对称正说明 10 是保守笔误而非设计。
          for (const c of (ev as { calls: Array<{ capability?: unknown; cacheKey?: unknown; cacheType?: unknown; cacheLabel?: unknown; cacheData?: unknown }> }).calls.slice(0, 400)) {
            if (!c || typeof c !== 'object') continue;
            bigdataCalls.push({
              ...(typeof c.capability === 'string' ? { capability: c.capability.slice(0, 50) } : {}),
              ...(typeof c.cacheKey === 'string' ? { cacheKey: c.cacheKey.slice(0, 200) } : {}),
              ...(typeof c.cacheType === 'string' ? { cacheType: c.cacheType.slice(0, 50) } : {}),
              ...(typeof c.cacheLabel === 'string' ? { cacheLabel: c.cacheLabel.slice(0, 200) } : {}),
              ...(c.cacheData !== undefined ? { cacheData: c.cacheData } : {}),
            });
          }
        }
        else if (ev.type === 'plans' && Array.isArray((ev as { steps?: unknown }).steps)) {
          // ★方案选择卡（第十六轮·与主对话 jobs 转发同款）：AI 要用户拍板时弹编号方案——网页端点选、IM 端打数字同语义。
          const pv = ev as { question?: unknown; steps: unknown };
          const steps = (Array.isArray(pv.steps) ? pv.steps : []).slice(0, 4).map((st) => {
            const x = (st && typeof st === 'object' ? st : {}) as { question?: unknown; items?: unknown; recommended?: unknown };
            return {
              ...(typeof x.question === 'string' ? { question: x.question.slice(0, 300) } : {}),
              items: (Array.isArray(x.items) ? x.items : []).slice(0, 4).map((it) => {
                const y = (it && typeof it === 'object' ? it : {}) as { title?: unknown; detail?: unknown };
                return { title: String(y.title || '').slice(0, 120), ...(typeof y.detail === 'string' ? { detail: y.detail.slice(0, 500) } : {}) };
              }).filter((it) => it.title),
              ...(typeof x.recommended === 'number' ? { recommended: x.recommended } : {}),
            };
          }).filter((st) => st.items.length >= 2);
          if (steps.length) plansData = { ...(typeof pv.question === 'string' ? { question: pv.question.slice(0, 300) } : {}), steps };
        }
        else if (ev.type === 'sources' && Array.isArray((ev as { items?: unknown }).items)) {
          // ★联网来源（第十四轮·模块H·与主对话 jobs 转发同款）：引擎 web_search/web_fetch 真命中 → 实时 emit 来源 URL。
          for (const it of (ev as { items: Array<{ ref?: unknown; url?: unknown; title?: unknown }> }).items) {
            const ref = typeof it.ref === 'string' ? it.ref : typeof it.url === 'string' ? it.url : typeof it.title === 'string' ? it.title : '';
            if (ref) webSources.push({ source: 'web', ref: ref.slice(0, 300) });
          }
          if (webSources.length > 40) webSources.splice(0, webSources.length - 40);
        }
        else if (ev.type === 'error') { error = ev.error || '引擎出错'; errorTransient = ev.transient === true; }
        else if (ev.type === 'file' && ev.b64) {
          // 文件产物：name/mime/ext/b64（make_document / docgen 产出）。
          // ★T144：成品正文随事件带回（外部通道 allow_fs_read 恒 false，模型看不见自己刚做的文件——靠这份正文回挂）。
          files.push({
            name: ev.name, mime: ev.mime, ext: ev.ext, b64: ev.b64,
            ...(typeof ev.text_preview === 'string' && ev.text_preview ? { textPreview: ev.text_preview } : {}),
            ...(ev.text_truncated === true ? { textTruncated: true } : {}),
          });
        } else if (ev.type === 'image' && Array.isArray(ev.images)) {
          // 生图产物：每个元素 {b64,mime} 或 {url}。
          for (const im of ev.images) {
            if (im && (im.b64 || im.url)) images.push({ b64: im.b64, mime: im.mime, url: im.url });
          }
        } else if (ev.type === 'video' && ev.video && (ev.video.b64 || ev.video.url)) {
          // 做视频产物（make_video 工具）：{b64,mime}。通道侧作 .mp4 文件交付（见 gateway-reply 折叠进 files）。
          videos.push({ b64: ev.video.b64, mime: ev.video.mime, url: ev.video.url });
        } else if (ev.type === 'memory' && ev.text) {
          // 长期记忆回写（remember 工具）——与网页端一致，微信路径也持久化（自我进化）。
          // 记忆一·分类三段字段随事件透传（memoryExtraFromEvent 五路共用一处归一；缺省即老路，逐字节零回归）。
          memories.push({ kind: ev.kind === 'preference' ? 'preference' : 'fact', text: ev.text, important: !!ev.important, ...memoryExtraFromEvent(ev) });
        } else if (ev.type === 'memory_profile' && typeof ev.text === 'string') {
          // 用户画像覆盖更新（update_profile 工具）。
          profile = ev.text;
        } else if (ev.type === 'memory_forget' && typeof ev.query === 'string' && ev.query.trim()) {
          // 记忆六·严格遗忘（forget 工具）——外部通道里也真删，调用方据此对该用户工作区执行 memory.forget。
          forgets.push(ev.query);
        } else if (ev.type === 'schedule' && ev.name && ev.prompt) {
          // AI 自建定时任务（create_scheduled_task 工具）——外部通道里也能登记，调用方据此落库到调度器。
          schedules.push({ name: ev.name, schedule: ev.schedule, prompt: ev.prompt, output: ev.output });
        } else if (ev.type === 'skill' && ev.name && ev.prompt) {
          // AI 自建技能（create_skill 工具）——外部通道里也能登记，调用方据此落库到该用户技能库。
          skillWrites.push({ name: ev.name, prompt: ev.prompt, category: ev.category, description: ev.description });
        } else if (ev.type === 'mcp_status' && ev.id) {
          // MCP server 连接状态（连上+工具数 / 失败+原因）——外部通道里也回写面板，诚实展示连没连上。
          mcpStatus.push({ id: ev.id, ok: ev.ok, toolCount: ev.toolCount, error: ev.error });
        }
      } catch {
        /* 忽略非 JSON 行 */
      }
    };
    const readLines = onChildRawLines(child.stdout, onLine);
    child.on('error', (e) => {
      watchdog.stop();
      feeder?.disarm();
      resolve({ text, files, images, error: '引擎启动失败：' + e.message });
    });
    child.on('close', (code, signal) => {
      watchdog.stop();
      feeder?.disarm();
      const restEc = readLines.takeRest();
      if (restEc.trim()) onLine(restEc); // 残行 flush（最后一行没带换行也不丢）
      // ★被用户停止（2026-08-28）：已流出的部分内容照常带回（text/files 全在）、不标错误（用户主动停的≠失败）、
      //   消费者据 r.aborted 诚实收尾。此路径优先于崩溃补错（被杀的 signal 会被 engineCrashError 误当异常）。
      if (feeder?.aborted()) {
        resolve({ text: stripThink(text), files, images, videos, memories, profile, forgets, schedules, skillWrites, mcpStatus, think: extractThink(text).slice(0, 20000) || undefined, toolCalls: toolCalls.length ? toolCalls : undefined, statuses: statuses.length ? statuses : undefined, aborted: true, ...(webSources.length ? { sources: webSources } : {}), ...(plansData ? { plans: plansData } : {}), ...(codingPlanData ? { codingPlan: codingPlanData } : {}), ...(knowledgeWrites.length ? { knowledgeWrites } : {}), ...(todos.length ? { todos } : {}), ...(kbTaskStarts.length ? { kbTaskStarts } : {}), ...(bigdataCalls.length ? { bigdataCalls } : {}), ...(localModels.length ? { localModels } : {}), ...(kbTaskCancel ? { kbTaskCancel: true } : {}) });
        return;
      }
      // 剥离思考过程：推理模型把 <think> 内联进正文，外部通道会把全文原样发给真人——这里在成品全文上统一剥。
      const think = extractThink(text).slice(0, 20000) || undefined; // ★同源提取（多块全收·闭合/未闭合同 stripThink 口径·此前 heredoc 把 \b 塞成 0x08 致恒空）
      const cleaned = stripThink(text);
      // 异常退出绝不静默（#588）：崩了/被杀又「正文/文件/图片/视频全空」、还没自报错时补一句诚实错，
      //   由上层（gateway-reply / 个人微信消费者）据 error 发一句给对面的人；任何一样产出、或已有错都不碰（零回归）。
      const finalErr = engineCrashError({
        code,
        signal,
        hasOutput: false,
        existingError: error || (code === 0 && !completed ? '引擎未返回完成标记，请检查已有结果。' : undefined),
      });
      // 退出码 75（EX_TEMPFAIL：引擎主动发的「可整轮重跑」信号，见 cli.cmd_chat）即便事件没收到也按瞬时类算。
      const finalTransient = (errorTransient || code === 75) && !effects && !cleaned.trim();
      resolve({ text: cleaned, files, images, videos, memories, profile, forgets, schedules, skillWrites, mcpStatus, think, toolCalls: toolCalls.length ? toolCalls : undefined, statuses: statuses.length ? statuses : undefined, error: finalErr, transient: finalErr ? finalTransient : undefined, ...(webSources.length ? { sources: webSources } : {}), ...(plansData ? { plans: plansData } : {}), ...(codingPlanData ? { codingPlan: codingPlanData } : {}), ...(knowledgeWrites.length ? { knowledgeWrites } : {}), ...(todos.length ? { todos } : {}), ...(kbTaskStarts.length ? { kbTaskStarts } : {}), ...(bigdataCalls.length ? { bigdataCalls } : {}), ...(localModels.length ? { localModels } : {}), ...(kbTaskCancel ? { kbTaskCancel: true } : {}) });
    });
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      error = '写入引擎失败：' + (e as Error).message;
      stopEngineTree(child);
    }
  });
}

// 排队和退避都能立即取消。只有实际运行引擎时才占共享名额。
type Feeder = import('./progress.js').LiveFeeder;

async function waitBeforeRetry(ms: number, feeder?: Feeder): Promise<void> {
  if (feeder?.aborted()) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    feeder?.arm(() => { clearTimeout(timer); resolve(); });
  });
  feeder?.disarm();
}

async function channelAttempt(
  payload: unknown, onProgress?: (text: string) => void, convKey?: string, feeder?: Feeder,
): Promise<EngineChatResult> {
  try {
    return await withFairSlot(sharedEngineGate(), convKey || 'external',
      () => spawnEngineChat(payload, onProgress, convKey, feeder),
      feeder && {
        get destroyed() { return feeder.aborted(); },
        once: (_, cancel) => feeder.arm(cancel),
        off: () => feeder.disarm(),
      }, onProgress);
  } catch (e) {
    if (e instanceof GateAbortedError) return { text: '', files: [], images: [], aborted: true };
    throw e;
  }
}

/** 运行外部通道一轮请求。整个过程计入在途任务，重试时重新按账号排队。 */
export async function runEngineChat(
  payload: unknown,
  onProgress?: (text: string) => void,
  convKey?: string,
  feeder?: import('./progress.js').LiveFeeder,
): Promise<EngineChatResult> {
  // T94：登记为「在跑的活」——关停时要等这条回复到检查点，绝不半路砍掉用户的答复（含瞬时失败自动重试的整段等待）。
  const leaveInflight = enterInflight('channel');
  try {
    // 瞬时失败自动整轮重试（用户 2026-08-12「API 不稳定任务就失败」）：引擎报 transient（网络断/超时/5xx/限流/挂死）时，
    //   隔 45s/90s 自动重试至多 2 次——通道回复只在**最后统一发出**（spawnEngineChat 全部收完才 resolve），重试绝不重复回消息；
    //   且每轮全新子进程+全新连接，对持续几分钟的 API 抖动最有效。非瞬时失败（鉴权/参数/地区）照旧一次即收尾、绝不空烧。
    const WAITS_MS = [45_000, 90_000];
    let r = await channelAttempt(payload, onProgress, convKey, feeder);
    for (let i = 0; r.error && r.transient && i < WAITS_MS.length; i += 1) {
      // ★用户已停止（2026-08-28）：等待重试期间被停也一样停——不再开新一轮（子进程已被杀/这轮没开）、不再空烧。
      //   停止≠失败：抹掉这轮的瞬时错误、标 aborted，消费者据此诚实收尾（别发「抱歉没生成」的致歉）。
      if (feeder?.aborted()) { r = { ...r, error: undefined, transient: undefined, aborted: true }; break; }
      log.warn(`外部通道引擎遇到瞬时失败（${r.error.slice(0, 120)}），${Math.round(WAITS_MS[i] / 1000)} 秒后自动重试（第 ${i + 2} 轮）`);
      onProgress?.(`模型暂时不稳定，${Math.round(WAITS_MS[i] / 1000)} 秒后自动重试（第 ${i + 2} 次）…`);
      feeder?.status(`等待模型恢复，${Math.round(WAITS_MS[i] / 1000)} 秒后重试。`);
      await waitBeforeRetry(WAITS_MS[i], feeder);
      if (feeder?.aborted()) { r = { ...r, error: undefined, transient: undefined, aborted: true }; break; } // 等待期间用户点了停止 → 不再重跑
      const next = await channelAttempt(payload, onProgress, convKey, feeder);
      // T146：上一轮虽然失败，模型额度是真烧了的——把两轮的账合并带走，绝不因为「只留最后一轮」少算钱。
      const merged = mergeUsageBits(r.usage, next.usage);
      // 部署本地模型：失败那一轮里已经拉好的模型也是真下到本机的——两轮的一并带走去登记，绝不因为「只留最后一轮」漏登。
      const models = [...new Set([...(r.localModels || []), ...(next.localModels || [])])];
      const cancel = !!(r.kbTaskCancel || next.kbTaskCancel); // 「别整理了」同理：哪一轮说过都算
      r = { ...next, ...(merged ? { usage: merged } : {}), ...(models.length ? { localModels: models } : {}), ...(cancel ? { kbTaskCancel: true } : {}) };
    }
    // 2026-10-21（目标：任务没做完就停）：通道侧（微信/企微/钉钉/飞书）的回复是**整轮收完才发**，用户没法点「继续」。
    //   计划还有没完成的步骤、且这一轮确实干了活（有工具调用或正文）→ 自动再跑**一轮**（只给一次），把活做完再回。
    try {
      // 只为「对象型 payload」做接续：万一是字符串/别的形状，展开它会把字符摊成键——宁可不接，绝不弄坏参数。
      const pobj = (payload && typeof payload === 'object' ? payload : {}) as { messages?: Array<{ role: string; content: string }> };
      const canSpread = !!payload && typeof payload === 'object';
      const open = openStepsOfPlan(r.codingPlan && Array.isArray(r.codingPlan.steps) ? r.codingPlan.steps : undefined);
      const worked = (r.toolCalls && r.toolCalls.length > 0) || (r.text && r.text.trim().length > 0);
      if (canSpread && !r.error && !r.aborted && open > 0 && worked && Array.isArray(pobj.messages) && pobj.messages.length > 0) {
        const round = 1;
        log.info(`通道侧续跑：计划还有 ${open} 步没做完，整轮再跑一次（会话 ${convKey || 'external'}）`);
        onProgress?.(`计划还有 ${open} 步没做完，正在自动接着做…`);
        const contPayload = {
          ...(payload as object),
          messages: withContinuation(pobj.messages, r.text || '', serverContinuationText(round)),
          plan_continuation: true,
          plan_has_product: !!(r.files?.length || r.images?.length),
        };
        const next = await channelAttempt(contPayload, onProgress, convKey, feeder);
        // 两轮的产出/副作用一律**合并**（mergeChatRounds：纯函数、逐字段列清，单测按字段钉着）
        r = mergeChatRounds(r as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>) as unknown as EngineChatResult;
        if (process.env.OWL_DEBUG_MERGE) log.info(`通道续跑合并：${r.text.length} 字 · 图 ${(r.images || []).length} · 文件 ${(r.files || []).length}`);
      }
    } catch { /* 自动接续只是锦上添花，绝不影响原本已经拿到的回复 */ }
    return r;
  } finally {
    leaveInflight();
    feeder?.finish();
  }
}
