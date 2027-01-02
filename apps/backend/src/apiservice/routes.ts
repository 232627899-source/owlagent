import { Router, type Response } from 'express';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { authenticateApiKeyRequest } from '../server/prebody-auth.js';
import { setSSE } from '../core/http.js';
import { createLogger } from '../core/logger.js';
import { newTraceId } from '../core/trace.js';
// engineCrashError：spawn 收尾诚实补错；buildHarnessContext：联网搜索·套餐 Harness（用户 2026-07-12「所有外部通道都要和对话窗口一样联网搜索」）——
//   接口服务是「最后一处外部通道」，与网页对话共用同一处：配了豆包搜索就把 doubao_search 暴露给模型（国内直连）、没配就只留本地 web_search 兜底。
import { engineCrashError, buildHarnessContext, engineSpawnConfig, buildProviders, onChildRawLines, apiWorkspaceRoot, stopEngineTree } from '../core/engine-run.js';
import { enterInflight } from '../runtime/inflight.js'; // T94：接口服务在跑时关停要等它到检查点
import { trackEngineChild } from '../runtime/engine-pids.js'; // T94：引擎子进程 pid 台账
import { startEngineNoProgressWatchdog } from '../core/no-progress.js'; // P1-2：零输出看门狗（防引擎挂死永占共享名额）
import type { ApiServiceStore } from './store.js';
import type { ModelStore } from '../models/store.js';
import type { ToolSettingsStore } from '../tools/store.js';
import type { PersonaStore } from '../personas/store.js';
import { sharedSkillsKeyFor, SKILL_TURN_BUDGET_MS, type SkillsStore } from '../skills/store.js';
import type { MemoryStore } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { engineMediaAccess, mediaAccessForWorkspace } from '../media/access.js';
import type { AuthService } from '../auth/service.js';
import { arbitrateContextBudget, contextBudgetFor, memoryCandidate, recombineMemoryTiers } from '../context/budget.js';
import { chainContextWindow } from '../context/model-window.js'; // C16：整条回退链的窗口——认不出就按不知道处理（并如实报一行）
// 知识库（RAG）：与网页对话/官方网关/定时任务**共用同一条统一知识网关**（knowledge/gateway.ts·gatewayAssemble 向量优先·关键词兜底·无库/未命中→空块）。
//   接口服务（/api/v1 OpenAI 兼容）作答也按绑定用户的知识库、以调用方最后一句作检索注入命中资料——与它已注入的「记忆」对称、与网页/网关同口径。缺省→不注入·逐字节零回归。
import { gatewayAssemble } from '../knowledge/gateway.js';
import { turnKbQuery, prevUserTextOf } from '../knowledge/fusion.js'; // 2026-09-25 短句追问带上一句查知识库（与网页对话同一把尺）
import { issueKnowledgeGrant } from '../knowledge/search-grants.js'; // 2026-09-21 干活中途查知识库的检索票
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
// 品牌风格（LOGO/品牌色/来源水印）与媒体生成（生图/生视频/生音乐/生语音）：与网页对话/定时任务/官方网关/个人微信**共用同一份**下发口径——
//   接口服务作为第 5 条注入路，此前只有「文本答复四件套」（人设/技能/记忆/工具），漏了品牌与媒体生成；#437 虽已接「文件交付」却没接「媒体生成」（上游不产媒体、交付管道形同虚设）。
//   现按同口径补齐：resolveBrandStyle 让接口出设计稿也和真人对话一样自动放 LOGO；build*Gen 复用定时任务同源构造器（绝不另写一套）。纯提示/模型调用·不碰任何 allow_* 安全红线。
import { resolveBrandStyle } from '../chat/brand-style.js';
import { resolveDocFormat, resolvePptFormat, systemWithDocStyle } from '../chat/doc-format.js';
import { resolveVideoFormat } from '../chat/video-format.js';
import { resolveAnimationFormat } from '../chat/animation-format.js';
import { saveProducedFile as persistProducedFile, type ProducedFileRaw, type SavedFile } from '../chat/file-delivery.js';
import { mediaForTurn } from '../chat/mediaresolve.js';
import { stripThink } from '../core/text-clean.js';
import { acquireEngineSlot } from '../core/fair-gate.js';
import { localModelName, registerLocalModels } from '../models/local-deploy.js'; // 部署本地模型：拉好的模型登记进绑定账号（各面同一处）
import { classifyChannelFastLane } from '../chat/fastlane.js'; // 快速回答（2026-09-18·与网页对话 / 外部通道 / 群聊同一套判据·只给非流式调用）
import { API_UNCARRIED_TOOLS, withUncarried } from '../tools/face-tools.js'; // 各面「接不住结果的工具」同一处真源（假回执防线）
import type { UsageRecorder } from '../usage/store.js'; // T146：六面记账点共用的记账依赖面（唯一真源）
import { UsageAcc, parseUsageEvent, type UsageRecordBits } from '../chat/usage-collect.js'; // T146：模型调用维度台账（六面共用一把尺）

const log = createLogger('apiservice');

/** 引擎子进程启动配置（与 chat 一致：UTF-8 + Windows PATH 修正 + 系统代理透传）。 */

interface EngineResult {
  text: string;
  error?: string;
  /** T146 模型调用维度台账：本次请求里每一次模型调用（含工具往返/回退换家）的 token/首字累加结果。
   *  引擎没吐 usage → undefined → 记账与回执退回字符口径（老行为逐字节一致）。 */
  usage?: UsageRecordBits;
}

export type { ProducedFileRaw, SavedFile } from '../chat/file-delivery.js';

/** 从文件事件抽取待交付产物。小文件保留 base64；大文件路径先保存、落盘前再校验当前工作区。 */
export function producedFilesFromEvent(ev: unknown): ProducedFileRaw[] {
  const e = (ev || {}) as {
    type?: string;
    b64?: string;
    source_path?: string;
    name?: string;
    mime?: string;
    ext?: string;
    images?: Array<{ b64?: string; mime?: string; url?: string } | null | undefined>;
    video?: { b64?: string; source_path?: string; mime?: string; name?: string; ext?: string };
  };
  if (e.type === 'file' && (e.b64 || e.source_path)) {
    return [{ kind: 'file', name: e.name, mime: e.mime, ext: e.ext, b64: e.b64, source_path: e.source_path }];
  }
  if (e.type === 'image' && Array.isArray(e.images)) {
    const out: ProducedFileRaw[] = [];
    for (const im of e.images) {
      if (im?.b64) out.push({ kind: 'image', mime: im.mime, b64: im.b64 });
      else if (im?.url) out.push({ kind: 'image', mime: im.mime, url: im.url });
    }
    return out;
  }
  if (e.type === 'video' && (e.video?.b64 || e.video?.source_path)) {
    return [{ kind: 'video', ...e.video }];
  }
  return [];
}

/**
 * 产出文件的「人话交付说明」，追加到接口正文末尾。**没有任何文件产出 → 返回空串**（纯文字问答一字不变·零回归铁律）。
 *  - 公开/云端模式：如实说明本接口以纯文字应答、**暂不能直接回传文件本体**；文件已存入该账号、需登录网页版或改用对话通道下载（绝不假装成功）。
 *  - 本地/桌面模式：直接给出同源下载地址（拼上本服务地址即可打开）。
 * saveFailed>0（生成了却没能存盘）也如实说明，指路网页/对话通道重试。
 */
export function buildFilesNote(saved: SavedFile[], saveFailed: number, publicMode: boolean): string {
  if (!saved.length && saveFailed <= 0) return '';
  const kindLabel = (k: SavedFile['kind']): string => (k === 'image' ? '图片' : k === 'video' ? '视频' : '文件');
  const lines: string[] = ['', '──────────'];
  if (saved.length) {
    lines.push(`本次还生成了 ${saved.length} 个文件：`);
    saved.forEach((s, i) => {
      lines.push(
        publicMode
          ? `${i + 1}. ${s.name}（${kindLabel(s.kind)}）`
          : `${i + 1}. ${s.name}（${kindLabel(s.kind)}）：${s.url}`,
      );
    });
    lines.push(
      publicMode
        ? '说明：本接口以纯文字应答，暂不能直接把文件本体回传给你；文件已存入该账号的媒体库，请登录网页版或改用对话通道查看下载。'
        : '（以上为文件的同源下载地址，拼上本服务地址即可打开下载。）',
    );
  }
  if (saveFailed > 0) {
    lines.push(`另有 ${saveFailed} 个文件生成后未能存盘，请改用网页版或对话通道重试获取。`);
  }
  return lines.join('\n');
}

/**
 * 流式应答的「引擎出错」兜底文案（诚实·绝不把失败伪装成成功）：SSE 一旦开始就发出了 200 头、改不了 HTTP 状态码，
 * 故当引擎**没吐出任何正文就出错**（模型全失败 / 额度用尽 / 引擎启动失败等）时，把错误作为一段正文补发，
 * 让调用方真看到「为什么没有答复」，而不是收到一个看着正常、实则空白的成功流——与非流式那条 `error && !text → 502` 同口径。
 * 有正文（text 非空）→ 返回 null（正文即答复，沿用非流式"有正文就不因 error 打断"策略）；无错误 → null（逐字节零回归·正常流一字不变）。
 */
export function streamErrorChunkContent(streamedText: string, error: string | undefined): string | null {
  if (error && !streamedText) return '（服务出错：' + error + '）';
  return null;
}

/**
 * 归一 OpenAI /chat/completions 一条消息的 content 到引擎原生形状 {text, images}。
 * OpenAI 视觉标准把 content 写成多模态数组（[{type:'text',text},{type:'image_url',image_url:{url}}]，含裸字符串 image_url 的变体）；
 * 而引擎三条通道（_openai_messages / build_messages / responses）都从**独立的 images 字段**读图、content 只收字符串正文
 * （与网页对话下发的 {role,content,images} 同形）。故这里把数组拆开：文字部分拼成 content、image_url 部分收进 images——
 * 绝不把图 JSON.stringify 成一坨文字**静默丢掉**（与全链「绝不静默丢用户附件」铁律一致），同时让 RAG/技能/记忆检索拿到干净正文而非 JSON 噪声。
 * 字符串 content 原样透传、无图（images 为空→上游不带该键，逐字节零回归）；null/其它类型 → 空正文 / JSON 兜底、无图。
 */
export function normalizeOpenAIContent(content: unknown): { text: string; images: string[] } {
  if (typeof content === 'string') return { text: content, images: [] };
  if (Array.isArray(content)) {
    const texts: string[] = [];
    const images: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part) texts.push(part);
        continue;
      }
      if (!part || typeof part !== 'object') continue;
      const p = part as { type?: unknown; text?: unknown; image_url?: unknown };
      if (p.type === 'image_url' || p.type === 'input_image') {
        // 标准是 {image_url:{url}}；部分客户端 / Responses 风格用裸字符串 {image_url:'...'}——两种都认得出，图绝不丢。
        const iu = p.image_url;
        const url = typeof iu === 'string' ? iu : iu && typeof iu === 'object' ? (iu as { url?: unknown }).url : undefined;
        if (typeof url === 'string' && url) images.push(url);
        continue;
      }
      // type:'text' 以及任何「未知但带纯文本」的 part 都不吞字（宁可多留文字也绝不静默丢正文）。
      if (typeof p.text === 'string' && p.text) texts.push(p.text);
    }
    return { text: texts.join('\n'), images };
  }
  if (content == null) return { text: '', images: [] };
  return { text: JSON.stringify(content), images: [] };
}

/**
 * 把一份原始产出落盘到「绑定用户的媒体库」，返回可回传的 {kind,name,url}；落盘失败/空图 → null（调用方计入未存盘数、如实告知）。
 * 走与网页对话/官方网关**同一条**下游管道（MediaStore.save / saveFileB64）：任何扩展名放行、只落小 URL、按用户目录隔离。
 * userKey＝该用户专属目录名（与属主下载闸同口径），云端属主登录后可下载、本地可直接下载。
 */
function saveProducedFile(media: MediaStore, userKey: string, f: ProducedFileRaw, workspaceRoot: string): SavedFile | null {
  try {
    return persistProducedFile(media, userKey, f, workspaceRoot);
  } catch (e) {
    log.warn('接口服务产出文件落盘失败：' + (e as Error).message);
    return null;
  }
}

/** 跑一次引擎 chat（裸 spawn，不过闸）：stdin 喂 payload，stdout 按行收事件；delta 累积为正文，onDelta 实时回调（流式用）；
 *  文件/图片/视频事件（此前被直接丢弃）经 producedFilesFromEvent 抽出后交 onFile 逐个回调（供落盘 + 回传）。 */
function spawnEngineChat(
  payload: unknown,
  workspaceKey: string,
  onDelta?: (t: string) => void,
  onFile?: (f: ProducedFileRaw) => void,
  onLocalModel?: (model: string) => void, // 部署本地模型（2026-09-18）：拉取完成的模型名交路由登记（此前这一面不接·工具却回「正在登记」）
): Promise<EngineResult> {
  return new Promise((resolve) => {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    // 2026-10-18（A2）：这次接口调用的关联 id——对外接口没有作业 id，出问题时只能靠时间戳翻日志。
    const traceId = newTraceId('api');
    const startedAt = Date.now();
    /** 收尾统一出口：先记一行带 traceId 的日志，再 resolve（四条收尾路径都过这里）。 */
    let settled = false;
    const finish = (r: EngineResult): void => {
      if (settled) return;
      settled = true;
      log.info(`[${traceId}] 接口调用收尾：${r.error ? '失败（' + String(r.error).slice(0, 80) + '）' : '正常'} · ${r.text ? r.text.length : 0} 字 · ${Date.now() - startedAt}ms`);
      resolve(r);
    };
    // 按调用者隔离引擎工作区（2026-09-16）：此前接口服务不设 OWLAGENT_FS_ROOT，所有调用者共用 <数据根>/workspace——
    //   甲留下的步骤计划 / 草稿续写点 / 抓取台账会被乙的下一次调用读到。这里每次一次性 spawn，env 只作用于这一次。
    const apiRoot = apiWorkspaceRoot(childEnv, workspaceKey);
    if (apiRoot) childEnv.OWLAGENT_FS_ROOT = apiRoot;
    childEnv.OWLAGENT_TRACE_ID = traceId; // 引擎侧将来要记也认这个（当前用于后端日志对齐）
    const child = spawn(py, ['-m', 'owlagent_engine.cli', 'chat'], {
      cwd: engineDir,
      env: childEnv,
      windowsHide: true,
    });
    trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    // ★P1-2 零输出看门狗（2026-10-18 审查）：本条 Promise 只有 close/error 会 settle——引擎挂在永不返回的调用上时，
    //   runEngineChat 的 finally 永不归还 sharedEngineGate 名额（池满后四类入口一起排队饿死）。口径＝零输出，不是跑得久。
    const watchdog = startEngineNoProgressWatchdog(() => {
      error = '引擎长时间没有新进展，已停止这次请求。请先核对已完成的操作。';
      stopEngineTree(child); // 连它拉起的程序一起停；先结束父进程再找子孙，在 Windows 上就找不到了
    });
    let text = '';
    let error: string | undefined;
    let sawDone = false;
    let producedFile = false; // 本轮有没有产出过文件（走 onFile 回传，不进 text）——异常退出判「是否一无所获」时，文件也算交付物
    const usageAcc = new UsageAcc();  // T146：本次请求每次模型调用的 token/首字逐条累加
    const onLine = (line: string): void => {
      const t = line.trim();
      if (!t || settled) return;
      try {
        const ev = JSON.parse(t) as { type?: string; text?: string; error?: string };
        if (!ev?.type) return;
        watchdog.touch();
        if (ev.type === 'delta' && ev.text) {
          text += ev.text;
          onDelta?.(ev.text);
        } else if (ev.type === 'done') {
          sawDone = true;
        } else if (ev.type === 'turn_reset') {
          sawDone = false;
          // 快速回答升级重跑（2026-09-18）：引擎作废本轮已收的半截、马上用完整功能重来——收着的半截清掉，只交回重跑后的完整答复。
          //   只有非流式调用会走快速回答（流式已经发出去的半截收不回，那种一律完整功能·见下方 fastLane），所以这里清掉就够了。
          text = '';
        } else if (ev.type === 'error') {
          error = ev.error || '引擎出错';
        } else if (ev.type === 'usage') {
          // T146 记账事件：纯服务端信号——★必须挡在 onFile 分支**之前**，否则会掉进 producedFilesFromEvent。
          usageAcc.add(parseUsageEvent(ev));
        } else if (ev.type === 'local_model_deploy') {
          const m = localModelName((ev as { model?: unknown }).model);
          if (m) onLocalModel?.(m);
        } else if (onFile) {
          // #437 收尾·接口文件交付：此前 delta/error 以外的事件一律被丢弃——含 make_document/make_image/make_video
          //   等工具产出的文件/图片/视频，导致外部调用方只收到「已生成…」文字却拿不到文件（半个结果）。
          //   现把这些事件抽出交 onFile 落盘 + 回传；纯文字问答不含这些事件 → 一次不调 → 逐字节零回归。
          for (const f of producedFilesFromEvent(ev)) {
            producedFile = true; // 只要真产出一个文件就记下——异常退出时不会把「其实出了文件」误判成一无所获
            onFile(f);
          }
        }
      } catch {
        /* 忽略非 JSON 行 */
      }
    };
    const readLines = onChildRawLines(child.stdout, onLine);
    child.on('error', (e) => {
      watchdog.stop();
      error = '引擎启动失败：' + e.message;
      finish({ text, error, ...(usageAcc.any ? { usage: usageAcc.toRecord() } : {}) });
    });
    child.on('close', (code, signal) => {
      watchdog.stop();
      const restAp = readLines.takeRest(); if (restAp.trim()) onLine(restAp); // 残行 flush（最后一行没带换行也不丢）
      // 剥离思考过程：推理模型把 <think> 内联进正文，接口服务的成品答复也不该把模型内心独白吐给调用方。
      // 已经返回的文字和文件保留；无结束标记时另外标明不完整。
      const out = stripThink(text);
      // T146：不管成功还是崩了，这次真烧掉的 token 都带出去记账 + 回执（失败轮同样花了钱）。
      finish({ text: out, error: engineCrashError({ code, signal, hasOutput: !!(out.trim() || producedFile), existingError: error, missingDone: !sawDone }), ...(usageAcc.any ? { usage: usageAcc.toRecord() } : {}) });
    });
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      finish({ text, error: '写入引擎失败：' + (e as Error).message, ...(usageAcc.any ? { usage: usageAcc.toRecord() } : {}) });
    }
  });
}

/**
 * 跑一次引擎 chat（**过全后端共享的公平并发闸**）：先按 key（＝调用方绑定用户名）排队拿名额，
 * 再 spawn 引擎；无论成败/异常，finally 必定归还名额（spawnEngineChat 永远 resolve、自吞异常 →
 * 名额绝不泄漏、绝不死锁）。占满时按用户公平排队（绝不丢请求、绝不限制谁的量/时长）。
 * 这样接口服务 /api/v1 与网页对话**共用同一个名额池**：一个人猛刷接口也占不满、挤不死别人。
 */
async function runEngineChat(
  payload: unknown,
  key: string,
  onDelta?: (t: string) => void,
  onFile?: (f: ProducedFileRaw) => void,
  onLocalModel?: (model: string) => void,
): Promise<EngineResult> {
  const release = await acquireEngineSlot(key);
  const leaveInflight = enterInflight('apiservice'); // T94：关停要等这次接口作答到检查点，绝不半路砍掉调用方的结果
  try {
    return await spawnEngineChat(payload, key, onDelta, onFile, onLocalModel);
  } finally {
    leaveInflight();
    release();
  }
}



/**
 * T146 · OpenAI 兼容回执的 usage 段：**采集不到就不许编**。
 *
 * 拿到上游真 token → 三个标准键回真数，另带 completion_chars（正文字符数，两把尺并存好核对）。
 * 拿不到（这家兼容口不认 include_usage，或引擎版本还没吐 usage）→ 三个标准键**仍是数字 0**
 *   （绝不改成字符串、绝不删键：严格的 OpenAI 客户端读不到数字会当场崩，那是对外接口能力倒退），
 *   另加 completion_chars 实数 + usage_note 如实说明「这一笔是字符数口径、不是 token」——
 *   调用方一眼分得清哪几笔能拿去跟服务商账单对账、哪几笔只是估算。
 */
function openaiUsageBody(
  tok: UsageRecordBits | undefined,
  chars: number,
): { prompt_tokens: number; completion_tokens: number; total_tokens: number; completion_chars?: number; usage_note?: string } {
  const inTok = tok?.inTok;
  const outTok = tok?.outTok;
  if (inTok != null || outTok != null) {
    return {
      prompt_tokens: inTok || 0,
      completion_tokens: outTok || 0,
      total_tokens: (inTok || 0) + (outTok || 0),
      completion_chars: chars,
    };
  }
  return {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    completion_chars: chars,
    usage_note: '字符数口径：本次上游未返回 token 用量，completion_chars 才是实数（三个标准 token 键保留为 0 只为兼容标准客户端，不代表真的用了 0 个 token）',
  };
}

/**
 * 管理端（05 篇模块 16 / 设置·接口服务）：开关 + 访问密钥增删启停。需登录 + settings 权限。
 * 密钥默认绑定**当前登录用户**（外部调用即以该用户身份跑引擎）。
 */
export function createApiServiceAdminRouter(store: ApiServiceStore): Router {
  const r = Router();
  const perm = requirePermission('settings');

  // ★T106·属主过滤：普通用户只看得见/管得着自己的密钥；管理员传 undefined＝看全部、管全部（运维能力一点不减）。
  //   修复前：默认权限就带 settings（auth/permissions.ts），任何同事都能列出全站所有人的密钥前缀与绑定用户名、
  //   甚至停掉/删掉别人的密钥。
  const ownerFilter = (res: Response): string | undefined => {
    const a = getAuth(res)!;
    return a.role === 'admin' ? undefined : a.username;
  };

  r.get('/', requireAuth, perm, (_req, res) => {
    res.json(store.listKeys(ownerFilter(res)));
  });
  // ★T106：这是**全站总开关**（一个人开关所有人的对外接口），原先任何 settings 用户都能翻——收成仅管理员。
  //   等价路径仍在：普通用户创建/启停/删除**自己的**密钥照旧自助，只是「全站开不开」交管理员定（403 文案直接指路）。
  r.post('/enabled', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') {
      res.status(403).json({ error: '对外接口的全站总开关仅管理员可改，请联系管理员在「设置·接口服务」里开启（你自己的密钥仍可自行新建/启停/删除）' });
      return;
    }
    res.json(store.setEnabled(!!(req.body as { enabled?: unknown })?.enabled));
  });
  r.post('/keys', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const label = String((req.body as { label?: unknown })?.label ?? '');
    const created = store.createKey(a.username, label);
    if (!created) {
      res.status(400).json({ error: '密钥数已达上限' });
      return;
    }
    res.json({ ok: true, plainKey: created.plainKey, key: created.key, ...store.listKeys(ownerFilter(res)) });
  });
  r.post('/keys/:id/enabled', requireAuth, perm, (req, res) => {
    const k = store.setKeyEnabled(req.params.id, !!(req.body as { enabled?: unknown })?.enabled, ownerFilter(res));
    if (!k) {
      res.status(404).json({ error: '密钥不存在' });
      return;
    }
    res.json({ ok: true, ...store.listKeys(ownerFilter(res)) });
  });
  r.delete('/keys/:id', requireAuth, perm, (req, res) => {
    const owner = ownerFilter(res);
    const ok = store.removeKey(req.params.id, owner);
    res.status(ok ? 200 : 404).json({ ok, ...store.listKeys(owner) });
  });

  return r;
}

/**
 * 对外 OpenAI 兼容端（挂 /api/v1）：用 `Authorization: Bearer <sk-owlagent-…>` 认证，命中后以绑定用户身份
 * 跑引擎。供 OpenClaw（接微信）等外部程序像调 OpenAI 一样调用本系统。
 * #437 收尾：已「和对话窗口一样」按绑定用户注入本角色人设(system)+已启用技能(skills)+长期记忆(memory)，
 * 并与网页对话/官方网关/个人微信/定时任务共用同一处全局预算仲裁；没配→空→零回归。安全红线不变（无任何 allow_ 高危开关）。
 * #437 收尾·文件交付：工具产出的文件/图片/视频（此前 delta 之外被直接丢弃、外部调用只收到「已生成…」文字却拿不到文件）
 *   现落到绑定用户的媒体库（与网页对话同一条落盘管道、按用户目录隔离），并在正文末尾如实交付：本地/桌面模式给同源下载地址；
 *   公开/云端模式属主闸下调用方拿不到匿名链接 → 如实说明「暂不能直接回传文件本体，请登录网页版或改用对话通道下载」（绝不假装成功）。
 *   没产文件 → 说明为空串 → 逐字节零回归。安全红线仍不变：不放开任何 allow_ 高危开关、不改动媒体下载属主闸。
 */
export function createOpenAICompatRouter(
  store: ApiServiceStore,
  modelStore: ModelStore,
  toolSettings?: ToolSettingsStore,
  personas?: PersonaStore, // 角色人设（#437·补齐最后一处外部通道）：按绑定用户注入本角色人设(system)，接口作答带角色口吻，与网页/网关/定时同口径
  skills?: SkillsStore, // 本角色已启用技能：按调用方最后一句自动召回、注入 skills，让接口也能复用该角色工作流（纯提示上下文·不引入能力）
  memory?: MemoryStore, // 长期记忆：按本角色召回注入 memory，接口作答也「记得」用户偏好；没配→空→零回归
  media?: MediaStore, // #437·文件交付：把工具产出的文件/图片/视频落到绑定用户的媒体库、回传同源地址；没传→退回旧行为（文件不回传·零回归）
  auth?: AuthService, // 解析绑定用户的专属目录名（与属主下载闸同口径·云端属主登录后可下载）+ 判断公开模式（决定交付说明措辞）
  knowledge?: KnowledgeStore, // 知识库（RAG）：按绑定用户的知识库、以调用方最后一句作检索注入命中资料——与网页/网关/定时同口径「和对话窗口一样」。没传→不注入·逐字节零回归。
  vectorIndex?: KnowledgeVectorIndex, // 知识库向量检索（本地固定嵌入）：与 knowledge 配套向量优先；缺省或未就绪→pickKnowledgeForChat 自动回落关键词检索（零回归）。
  /** T131 用量记账：对外接口的调用也进台账（记在密钥绑定的账号头上·三个出口都记）。缺省→不记账·零回归。 */
  usage?: UsageRecorder,  // T146：记账入参形状收归 usage/store.ts 一处真源（加列不必六处各改一遍）
  engineRun: typeof runEngineChat = runEngineChat,
): Router {
  const r = Router();

  r.get('/models', (req, res) => {
    const username = authenticateApiKeyRequest(req, res, store, auth);
    if (!username) return;
    const cfg = modelStore.getConfig(username);
    const ids = [...new Set(cfg.providers.flatMap((p) => p.models))];
    res.json({ object: 'list', data: ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'owlagent' })) });
  });

  r.post('/chat/completions', async (req, res) => {
    const username = authenticateApiKeyRequest(req, res, store, auth);
    if (!username) return;
    const body = (req.body ?? {}) as { messages?: Array<{ role?: string; content?: unknown }>; stream?: boolean; model?: string };
    const messages: Array<{ role: string; content: string; images?: string[] }> = (body.messages || []).map((m) => {
      const norm = normalizeOpenAIContent(m.content);
      const msg: { role: string; content: string; images?: string[] } = { role: m.role || 'user', content: norm.text };
      if (norm.images.length) msg.images = norm.images; // 视觉请求：图走独立 images 字段交给引擎既有看图能力（三通道都读）；纯文字→不带此键·逐字节零回归
      return msg;
    });
    if (!messages.length) {
      res.status(400).json({ error: { message: '缺少 messages', type: 'invalid_request_error' } });
      return;
    }
    const providers = buildProviders(modelStore, username);
    if (!providers.length) {
      res.status(400).json({ error: { message: '该用户未配置可用模型', type: 'invalid_request_error' } });
      return;
    }
    // 角色/记忆注入（#437·补齐最后一处外部通道·收口本文件原注「角色/记忆注入增强后加」）：接口服务此前只下发 disabled_tools（裸对话），
    //   人设/技能/记忆一直空着——现按绑定用户（workspaceKey＝用户名，与定时任务/个人微信同口径）注入本角色**人设(system)+已启用技能(skills)+长期记忆(memory)**，
    //   并与网页对话/官方网关/个人微信/定时任务**共用同一** arbitrateContextBudget（DRY 收口·绝不再各自裸拼；将来收紧总预算也一起收，绝不漂移成两套）。
    //   全是「提示上下文」：没配人设/没启用技能/没记忆 → 三者皆空 → 逐字节回到旧裸对话行为（零回归·空字段被 JSON 略去，payload 仍是 {providers,messages,disabled_tools}）。
    //   引擎侧 system 字段本就是唯一系统提示承载处（build_messages 跳过 messages 里的 system 角色），故注入人设绝不与调用方消息冲突。
    //   安全红线不变：payload 仍无任何 allow_* 开关，绝不放开跑命令/操作电脑/浏览器等高危能力（外部裸对话本就不授权高危）。
    const queryText =
      [...messages].reverse().find((m) => m.role === 'user')?.content || messages[messages.length - 1]?.content || '';
    const systemPrompt = personas?.activePrompt(username) || undefined;
    // 模块G·共享技能库（开发文档 §九）：本人订阅且共享库非空→并入共享技能键（与网页/定时/官方网关/个人微信共用同一处判定 sharedSkillsKeyFor）——
    //   接口服务外部裸对话也复用公司下发的标准工作流，与它已注入的「自己工作区技能」对称；未订阅/空→undefined→autoInject 走原 2 参路径（逐字节零回归）。
    //   纯提示上下文·安全红线不变（payload 仍无任何 allow_* 高危开关）。
    const skillsShared = sharedSkillsKeyFor(skills, username);
    // T117：对外接口同款首响预算（超预算先起跑·那次判定照旧跑完、结论进缓存供下一轮命中；本路无作业壳故不做当轮补注）。
    const skillsAuto = await skills?.autoInject(username, queryText, { ...(skillsShared ? { extraKeys: [skillsShared] } : {}), budgetMs: SKILL_TURN_BUDGET_MS, onDemand: true });
    const skillsBlock = skillsAuto?.block || undefined;
    const memScope = { sensitive: 'gate' as const, onDemand: [] as Array<{ name: string; text: string; note?: string }> }; // 敏感记忆这一轮用不着就按需给（2026-09-25 自检 F-09）
    const memoryBlock = (await memory?.renderBlockAuto(username, queryText, memScope)) || undefined;
    // 知识库（RAG）·与网页对话/官方网关/定时任务**共用同一条统一知识网关**（gatewayAssemble·向量优先·关键词兜底）：以调用方最后一句作检索，
    //   命中的资料作「用户存下来供作答的资料」并进记忆桶（memoryFinal）一起走仲裁——与它已注入的「记忆」对称，「和对话窗口一样」。
    //   共享库判定收口在网关内（作用域 account=username·与网页/网关/定时同一口径）。
    //   没传 knowledge / 未命中 → 空块 → memoryFinal 逐字节等同 memoryBlock（老用户零回归）。纯提示上下文·不碰安全红线。
    // C16：本轮那条链的上下文窗口（链上最小非零值）。知识条数与总预算据此放开；取最小是因为回退链上
    //   每一家共用同一份 system（知识都在里面），按大窗那家装配的上下文换到小窗那家就是必炸。
    const apiCtxWindow = chainContextWindow(providers, (m) => log.info(m)); // 认不出的家如实报一行（同名只报一次）
    // 2026-09-25：「总部在哪」「那 PT 呢」这类短追问，带上调用方传来的上一句一起查（与网页对话 / 外部通道同一把尺）；技能、记忆、快通道仍按原话。
    const previousQuery = prevUserTextOf(messages);
    const kbQuery = turnKbQuery(queryText, previousQuery); // 检查系统本身的一轮不预取（与网页对话同一把尺·2026-09-28）
    const kbBlock = (await gatewayAssemble({ knowledge, vectorIndex }, { account: username, workspaceKey: username, channel: 'api', ctxWindow: apiCtxWindow }, kbQuery)).block || undefined;
    // 阶段2·§10.3「不把知识并入记忆层」：知识独立中高档（优先于记忆档保留），记忆档只装记忆；
    //   passthrough 时 recombineMemoryTiers 逐字节等同旧 memoryBlock+'\n\n'+kbBlock 复合块（零回归）。
    const budgeted = arbitrateContextBudget([
      { tier: 'persona', text: systemPrompt || '', pinned: true },
      { tier: 'skills', text: skillsBlock || '' },
      { tier: 'knowledge', text: kbBlock || '' },
      memoryCandidate(memoryBlock), // T121：交付口径段进档内恒注入（永不裁）；接口服务是程序对程序调用，不落别人的交付口径
    ], contextBudgetFor(apiCtxWindow)); // C16：大窗模型上总预算随之抬高（地板恒为 400000·小窗零回归）
    // 快速回答（2026-09-18·与网页对话 / 外部通道 / 群聊同一套判据 chat/fastlane.ts）：确定不需要工具的轻问答不带工具指南与工具清单，
    //   每次少喂模型约 3.8 万字；带图、沾任何工具信号、承上一轮产出的应答一律完整功能。**只给「整段一次交回」的调用**——
    //   误判时引擎作废半截、自动换完整功能重跑；流式调用已经发出去的半截收不回，所以流式一律完整功能。
    const fastLane = !body.stream && classifyChannelFastLane({ text: queryText, messages });
    const brandStyle = memory ? resolveBrandStyle(memory, media, username) : null;
    const mediaAccess = mediaAccessForWorkspace(media, username);
    const docFormat = memory ? resolveDocFormat(memory, media, username, brandStyle, mediaAccess) : undefined;
    const pptFormat = memory ? resolvePptFormat(memory, media, username, mediaAccess) : undefined;
    const videoFormat = memory ? resolveVideoFormat(memory, media, username, mediaAccess) : undefined;
    const payload = {
      providers,
      ...(fastLane ? { fastLane: true } : {}),
      // 专家模式（用户 2026-07-04·所有通道一致）：接口服务也照绑定用户/角色配置的「多模型会诊 / 循环深度思考」更审慎作答。
      //   只多做几次模型调用＋把结论并进系统提示，绝不引入任何高危工具（跑命令/读写删文件/操作电脑/浏览器——本 payload 一律不带·安全红线不变）。没设过→null 不下发、零开销。
      expert: modelStore.resolveExpert(username),
      messages,
      // 媒体生成（生图/生视频/生音乐/生语音）：复用定时任务同源 build*Gen（modelStore, username）——与网页/定时/官方网关/个人微信同口径。
      //   补上 #437「文件交付」缺的上游产媒体能力（否则接口永远出不了图/视频，那段文件回传形同虚设）。没配对应媒体模型→build*Gen 返回空、模型自然不调、零额度开销。
      ...mediaForTurn(modelStore, username).generation(),
      // 品牌风格（模块E·用户 2026-07-02/07-04）：接口出海报/设计稿也**和真人在对话窗口一样**自动放本角色标准 LOGO/品牌色——共用同一份 resolveBrandStyle。
      //   memory 为可选依赖→有才现算、缺则 null 不下发；品牌关且无水印→resolveBrandStyle 返回 null（逐字节零回归）。
      brandStyle,
      ...(memory ? { docFormat, pptFormat, videoFormat } : {}),
      ...(memory ? { animationFormat: resolveAnimationFormat(memory, username, media, mediaAccess) } : {}),
      mediaAccess: engineMediaAccess(media, mediaAccess),
      system: memory ? systemWithDocStyle(budgeted.byTier.persona || undefined, docFormat, queryText, previousQuery) : budgeted.byTier.persona || undefined,
      skills: budgeted.byTier.skills || undefined,
      skills_on_demand: skillsAuto?.onDemand, // MEM-01：本轮只列了名字的技能全文（2026-09-23）
      memory_on_demand: memScope.onDemand.length ? memScope.onDemand : undefined, // 这一轮没展开的敏感记忆（F-09）
      memory: recombineMemoryTiers(budgeted.byTier) || undefined,
      // 2026-09-18 假回执清理：再叠上这一面接不住结果的工具（写记忆 / 待办 / 知识、中止整理、方案卡——tools/face-tools.ts）。只做减法。
      disabled_tools: withUncarried(toolSettings?.disabledEngineTools(username), API_UNCARRIED_TOOLS),
      rpa_ws: username, // 接口对话里的 RPA 工具只看绑定用户自己工作区的流程（2026-09-23）
      kb_grant: knowledge ? issueKnowledgeGrant({ account: username, workspaceKey: username, channel: 'api', ctxWindow: apiCtxWindow }) : undefined, // 2026-09-21 干活中途查知识库（只读·与轮前预取同作用域）
      // 工具·出厂参数覆盖（#438 Part C）：全局管理员配置，随每处 spawn 同口径下发；没调过→{}＝引擎全出厂·零回归。
      tool_overrides: toolSettings?.effectiveOverrides(),
      // ★联网搜索「和对话窗口一样」（用户 2026-07-12）：接口服务（最后一处外部通道）也把绑定用户配的「豆包搜索/专业数据集」套餐开关+密钥同口径下发——
      //   配了豆包搜索→接口对话也能像网页对话联网查资料（走国内端点、无需 VPN）；没配→undefined→只留本地 web_search 兜底（正是「没配就用本地搜索」）。
      //   纯只读联网查询工具·本 payload 仍无任何高危开关（跑命令/读写删文件/操作电脑/浏览器一律不带），安全红线分毫不变。
      harness: buildHarnessContext(modelStore, username),
    };
    const id = 'chatcmpl-' + randomUUID().replace(/-/g, '');
    const created = Math.floor(Date.now() / 1000);
    const model = body.model || 'owlagent';
    // T131 记账：接口服务的键＝API 密钥绑定的**账号**（外部程序没有「当前选中角色」这回事，
    //   刻意不跟随人类此刻在网页上点了哪个角色——否则对外接口的回答会随人类点选漂移，那是能力倒退）。
    //   model 记**真正跑的那个**（providers[0].model），不是调用方随口传的 body.model——要和服务商账单对得上。
    const billModel = String((providers[0] as { model?: unknown })?.model || model);
    // T146：token 列由引擎 usage 事件逐次累加而来（拿不到就一列都不落，绝不用 0 冒充真值）；
    //   model 以**真正跑的那家**为准（回退换家后不是 providers[0] 了）——要和服务商账单对得上。
    const bill = (text: string, ok: boolean, tok?: UsageRecordBits): void => {
      const { model: realModel, ...cols } = tok || {};
      try { usage?.record(username, { model: String(realModel || billModel), outChars: text.length, ok, workspaceKey: username, source: 'api', ...cols }); }
      catch { /* 记账失败不影响回包 */ }
    };

    // #437 收尾·文件交付：工具产出的文件/图片/视频落到「绑定用户」的媒体库，回传给调用方。
    //   落盘键＝该用户专属目录名（与网页对话/属主下载闸同口径：云端属主登录后可下载、本地可直接下载）；解析不到就退回用户名（本地够用）。
    //   media 没传（老接线/测试）→ onFile=undefined → 文件事件仍被丢弃、退回旧行为（零回归）。
    const userKey = auth ? auth.accounts.findByUsername(username)?.profileDir ?? username : username;
    const publicMode = auth?.publicMode ?? false;
    const savedFiles: SavedFile[] = [];
    let saveFailed = 0;
    const sourceRoot = apiWorkspaceRoot(process.env, username) || '';
    const onFile = media
      ? (f: ProducedFileRaw): void => {
          const s = saveProducedFile(media, userKey, f, sourceRoot);
          if (s) savedFiles.push(s);
          else saveFailed++;
        }
      : undefined;

    // 部署本地模型（2026-09-18·与网页对话同语义）：拉取完成的模型登记进绑定账号的模型列表（登记同一处 models/local-deploy.ts）；
    //   没登记上的那句如实说明随「文件交付说明」一起补在正文末尾。
    let modelNote = '';
    const onLocalModel = (m: string): void => {
      modelNote += registerLocalModels(modelStore, username, [m]);
    };

    if (body.stream) {
      setSSE(res);
      const { text: streamedText, error, usage: streamTok } = await engineRun(
        payload,
        username,
        (t) => {
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })}\n\n`);
        },
        onFile,
        onLocalModel,
      );
      // 引擎没吐出任何正文就出错时，把错误如实作为一段正文补发（SSE 头已发、改不了状态码）——绝不把失败伪装成看似正常的空白成功流。
      const errChunk = streamErrorChunkContent(streamedText, error);
      if (errChunk) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: errChunk }, finish_reason: null }] })}\n\n`);
      }
      // 收尾把「文件交付说明」作为最后一段正文补发（有文件才发；无文件→空串→不发→纯文字流逐字节零回归）。
      const note = buildFilesNote(savedFiles, saveFailed, publicMode) + modelNote;
      if (note) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: note }, finish_reason: null }] })}\n\n`);
      }
      const terminal = error
        ? { error: { message: error, type: 'engine_error' } }
        : { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
      res.write(`data: ${JSON.stringify(terminal)}\n\n`);
      bill(streamedText || '', !error, streamTok);  // T146：流式同样带上真 token（拿不到就一列都不落）
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const { text, error, usage: tok } = await engineRun(payload, username, undefined, onFile, onLocalModel);
    if (error && !text) {
      bill('', false, tok); // 失败也真烧了额度/次数，照记（ok=false）；已采到的 token 照带（半截也是真花的钱）
      res.status(502).json({ error: { message: error, type: 'engine_error' } });
      return;
    }
    // 文件交付说明追加到正文末尾；无文件→note 为空串→content 逐字节等于旧 text（零回归）。
    const note = buildFilesNote(savedFiles, saveFailed, publicMode) + modelNote;
    const respBody: {
      id: string;
      object: string;
      created: number;
      model: string;
      choices: Array<{ index: number; message: { role: string; content: string }; finish_reason: string | null }>;
      owlagent_error?: { message: string; type: string };
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; completion_chars?: number; usage_note?: string };
      owlagent_files?: Array<{ name: string; url: string; kind: string }>;
    } = {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text + note }, finish_reason: error ? null : 'stop' }],
      ...(error ? { owlagent_error: { message: error, type: 'engine_error' } } : {}),
      // T146 回执 usage 切真：拿到上游真 token 就回真数（此前恒回 0＝假数，调用方压根没法核账）。
      //   ★三个标准键**永远是数字**（拿不到仍是 0）——严格的 OpenAI 客户端读到字符串/缺键会当场崩，
      //     那是对外接口能力倒退；拿不到时另加 completion_chars / usage_note 两个附加键如实说明口径
      //     （未知键标准客户端一律忽略，与本文件 owlagent_files 同款做法）。
      usage: openaiUsageBody(tok, (text + note).length),
    };
    // 附加字段（标准 OpenAI 客户端忽略未知顶层字段·不破兼容）：有文件才带，让程序化调用方拿到 {name,url,kind} 直接引用。
    if (savedFiles.length) {
      respBody.owlagent_files = savedFiles.map((s) => ({ name: s.name, url: s.url, kind: s.kind }));
    }
    bill(text, !error, tok);
    res.json(respBody);
  });

  log.info('OpenAI 兼容接口路由已就绪（/api/v1）');
  return r;
}
