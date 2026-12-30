// 会话类型面与纯数据整形（2026-08-22 从 ChatHome.vue 等价拆出·方案 7.8 网页界面模块化第一片）：
// 消息/会话/方案向导的类型定义 + serializeConv（落盘整形）+ normalizePlans/migratePlansShape（方案卡归一与迁移）。
// 整块平移、逐字节未动；类型为编译期零运行风险，三个函数为纯数据变换。
// ChatHome.vue 以 import 原样引用（同名同对象·模板与逻辑零改动）。
import type { ChatMessage, ReplyModel } from '../api/chat.js';

/** 工具调用展示项（让用户"看得见"AI 在调什么工具）。ToolChip/合并逻辑已抽到 ../utils/toolChips（纯逻辑归 utils·真跑钉死）。 */
export interface ToolCall {
  name: string;
  args?: string;
  summary?: string;
  done: boolean;
  /** 试运行（dry_run·只核对不花钱）：步骤上标「试运行·未扣费」，落盘保留（刷新后参数已不在，靠它记住）。 */
  dryRun?: boolean;
}

/** AI 生成的可下载交付物（Word 等）：同源 URL + 中文友好文件名；savedPath 为已存到本机的真实路径（如桌面）。 */
export interface GenDoc {
  url: string;
  name: string;
  mime?: string;
  ext?: string;
  savedPath?: string;
}
/** 一条回复的用户反馈（13 篇五·显式反馈）：赞/踩 + 可选一句原因；随消息持久化、按用户隔离。 */
export interface MsgFeedback {
  rating: 'up' | 'down';
  reason?: string;
  at: number;
}
export interface ViewMessage extends ChatMessage {
  id?: string;
  images?: string[];
  imageNames?: string[]; // 与 images 同下标的图片文件名（多图角色推断用；随消息持久化，刷新后重发仍带着）
  videos?: string[]; // AI 生成的视频（make_video）同源 URL，前端用 <video> 播放
  docs?: GenDoc[]; // AI 直接生成的可下载文档（一键直生）
  pending?: boolean;
  status?: string;
  /** 进入"转写/分析/生成"这类长阶段的起始时刻（毫秒）；用于在状态行显示"已用时"。仅运行态、不持久化。 */
  statusSince?: number;
  tools?: ToolCall[];
  /** 工具调用列表是否手动展开（多步时默认折叠成一行摘要；仅当次界面状态，不持久化）。 */
  toolsOpen?: boolean;
  /** 「深度思考」卡片是否手动展开/收起（用户点过才以此为准；没点过按阶段默认：思考中展开、出正文后收起）。 */
  thinkOpen?: boolean;
  /** 本轮失败（可重试）。 */
  error?: boolean;
  /** ★ 已停止标记（2026-09-11·frontend-u-09）：这条回复是用户点「停止」截停的——气泡挂小角标，
   *  不然内容半截也看不出被停过（误以为说完了）。持久化（刷新后仍在）。 */
  stoppedByUser?: boolean;
  /** ★ 首响毫秒（2026-09-12·other-1-26）：从发出到第一条正文出现。后端一直在记（日志首响计时三段），
   *  前端始终没展示——补到消息页脚。仅实测口径（含排队等待），持久化。 */
  firstDeltaMs?: number;
  replyModel?: ReplyModel;
  /** 本轮失败是「本产品登录（会话）过期」——此时「重试」是死路一条（还没登录哪能重发），
   *  界面据此把「重试」换成「请重新登录」一键跳登录。仅运行态、不持久化：刷新后要么被引导去登录页、
   *  要么（本地版）已自动续得新令牌，那时该轮回落成可用的「重试」正好。 */
  authExpired?: boolean;
  /** 本轮失败是「还没配置模型」——「重试」没用（没模型可调），界面换成「去配置模型」直达按钮。仅运行态。 */
  noModel?: boolean;
  /** 失败的技术原文（折叠在"查看详情"里给高级用户；正文只显示大白话）。 */
  errorDetail?: string;
  /** 生成时间（毫秒时间戳）。 */
  at?: number;
  /** T115：产出这条助手消息的服务端作业 id。服务端权威落库与本地 PUT 靠它认同一条（重复重放不产生第二条）。持久化。 */
  jobId?: string;
  /** 用户对这条回复的赞/踩反馈（13 篇五）。 */
  feedback?: MsgFeedback;
  /** 篇18 §7.2 / 篇19：AI 提议的"需确认动作"——渲染「确认执行/取消」卡片；点确认即回"确认"执行。仅运行态、不持久化。
   *  run_command 带 command（命令原文）；operate_computer 带 kind='operate' + human（这步动作的人话）+ action/fingerprint。 */
  confirm?: {
    command?: string;
    kind?: string;
    human?: string;
    action?: string;
    fingerprint?: string;
    title?: string;
    risk?: string;
  };
  /** ★ 自动编程模式（用户 2026-06-20）：本轮被识别为编程任务、已切到「编程链」（强编程模型+编程参数）→ 该回复挂「编程模式」小标识。持久化（刷新后仍在）。 */
  coding?: { signal?: string };
  /** ★ 召回式注入可见化（需求文档 FR2 line157/192）：本轮自动命中并真注入给模型的技能（名+为什么触发了它的理由+置信度档位）→ 该回复挂「本轮自动应用了技能：X（理由/置信度）」。持久化（刷新后仍在）。 */
  skills?: Array<{ name: string; reason: string; confidence?: string; nameOnly?: boolean }>;
  /** ★ 极简模式（2026-08-21）：本条回复是极简态发出的（跳过技能/记忆/知识库自动加注、推理档压底）→ 气泡上挂「极简」小角标。持久化（刷新后仍在）。 */
  minimal?: boolean;
  /** 「本轮自动应用了技能」药丸是否手动展开（生成中实时展开看见；输出完成后默认收起成一行——主看输出内容，可点开回看；仅当次界面状态，不持久化）。 */
  skillsOpen?: boolean;
  /** ★ 任务计划卡（2026-07-22 编程工作台·2026-08-14 泛化办公）：多步任务的可见计划——模型 coding_plan 挂出的步骤及实时状态（每次带来整份快照、直接替换）。持久化（刷新后仍在）。
   *  状态值：pending/doing/done/failed/skip，另加 unchecked（黑盒 OA-20260819-01·运行收尾时仍 doing/pending 的步骤由后端落定成「未完成·需核对」——绝不假装完成、也绝不无限旋转）。 */
  codingPlan?: Array<{ text: string; status: string; note?: string; doing_since?: number }>;
  /** 计划类型（2026-08-14）：coding=编程（中途补充只认这档）/ office=办公；缺省（旧消息）按 coding 对待。 */
  codingPlanKind?: string;
  /** 计划终态时刻（秒·黑盒 OA-20260819-01）：运行收尾（成功/失败/被停三态）由后端落——前端计时据此冻结。持久化（刷新/切换会话后读它，不回退、不重启计时）。 */
  codingPlanEndedAt?: number;
  /** 计划挂出时刻（秒）：配 codingPlanEndedAt 算「共用时」冻结显示。持久化。 */
  codingPlanStartedAt?: number;
  /** ★ 编程工作台·验证证据（2026-07-30 优化②）：最近一次真跑过的验证命令与成败——步骤卡上显示「验证：xxx（通过/失败）」，跑了什么用户看得见。持久化。 */
  codingVerify?: { cmd: string; ok: boolean };
  /** ★ 编程工作台·完成总结（2026-07-31 优化①）：计划全部步骤有终态时的收口快照——计划卡底部一行「✅ 完成 N/M 步 · 改动 X 个文件」。持久化。 */
  codingSummary?: { total: number; done: number; failed: number; files: Array<{ path: string; op: string }>; media?: number; mediaByKind?: Record<string, number>; checkup?: { ok: boolean; issues: Array<{ file: string; problem: string }> } };
  /** ★ 子代理编排·结构化子任务进度（2026-08-15）：delegate_task 派出的子任务及实时状态（每次带来整份快照、直接替换）。持久化。 */
  delegateProgress?: Array<{ title: string; status: string; note?: string; elapsed?: number }>;
  /** 子代理模式：research（调研）/ code（编程）——卡片标题分得清。持久化。 */
  delegateKind?: string;
  /** ★ 编程工作台：本轮写/改/复制/删除过的文件清单（{path, op, backup?, backup2?}，op=write/edit/copy/delete/send；backup=覆盖前备份·有则可一键还原；backup2=更早一代备份·三代备份链）。持久化（刷新后仍在）。 */
  filesChanged?: Array<{ path: string; op: string; backup?: string; backup2?: string; at?: number }>;
  steer?: boolean; // 中途补充（生成中发的补充话·不打断）——气泡上带「补充」小标
  workbenchOpen?: boolean; // 工作台手动展开状态，缺省按任务状态判断
  /** ★ 终端可见化（2026-07-31）：本轮真执行过的命令卡（命令/退出码/工作目录/输出头尾/完整输出落盘路径）——跑了什么、结果如何，用户直接看见。持久化。 */
  /** hint＝失败的人话说明（引擎给，与回执同句）；open＝卡片展开状态（只在界面上、不存盘）。 */
  shellRuns?: Array<{ cmd: string; code: number; cwd: string; out: string; err: string; saved: string; hint?: string; open?: boolean }>;
  /** ★ 模块H·依据来源（开发文档 §10.5/§10.6）：本轮回答所依据的检索来源（记忆/知识库专属·共享/技能/联网），该回复下方「依据来源」分组折叠展示。持久化（刷新后仍在）。
   *  items 由后端起始（本地三类）+ 引擎运行时（联网）多次累加；stats＝本地检索统计（空召/截断），用于"本次没有本地依据"等透明提示。 */
  sources?: Array<{ source: string; ref: string; score?: number; title?: string; note?: string }>;
  sourceStats?: { mem: number; kb: number; skill: number; memTruncated: boolean; kbTruncated: boolean; empty: boolean } | null;
  /** 「依据来源」面板是否展开（仅界面状态，默认折叠）。 */
  sourcesOpen?: boolean;
  /** ★ 方案选择向导（用户 2026-08-15 首发·08-17 多步形态）：复杂且需求不明确时 AI 给出的方案卡——
   *  多步形态 steps（每步 question/items/recommended/answer）+ current 当前步 + done 已选完汇总；
   *  兼容老字段 question/items/recommended/chosen（老数据无 steps，cloneMessages 加载时迁移成向导形态）。
   *  auto＝超时未选完由系统按推荐补齐。持久化（刷新后卡片仍在、按 deadline 续算倒计时·不重新放水）。 */
  plans?: {
    question?: string;
    items?: Array<{ title: string; detail: string }>;
    recommended?: number;
    chosen?: string;
    auto?: boolean;
    at?: number;
    steps?: Array<{ question: string; items: Array<{ title: string; detail: string }>; recommended: number; answer?: string }>;
    current?: number;
    done?: string;
    timeoutMs?: number;
    deadline?: number;
  };
}

export interface MessageTombstone {
  id: string;
  jobId?: string;
  role?: 'user' | 'assistant' | 'system';
  at?: number;
  deletedAt: number;
}

/** 本地保存的对话（刷新/重启不丢）。图片体积大，本地只存文字，图片留在当前会话内存里。 */
export interface Conversation {
  id: string;
  title: string;
  /** T55 懒加载：非活跃会话的内存副本不带消息体（undefined＝未加载）；服务端与本地 idb 缓存永远是全量。 */
  messages?: ViewMessage[];
  updatedAt: number;
  revision?: number;
  messageTombstones?: MessageTombstone[];
  /** 用户手动改过名：标题不再被首条消息自动覆盖。 */
  renamed?: boolean;
  /** 置顶：排在列表最前，不被新对话挤下去。 */
  pinned?: boolean;
}

// ═══ 方案选择向导（2026-08-17·多步形态：编号选项/自定义/跳过/上一步下一步/✕按推荐直接执行）═══
export interface PlanStep { question: string; items: Array<{ title: string; detail: string }>; recommended: number; answer: string }
export interface PlansWizard { steps: PlanStep[]; current: number; done: string; auto: boolean; at: number; deadline?: number; timeoutMs?: number }
/** 把引擎负载规范化成向导结构（多步 steps 或单步 question/items 都收）——首发/重连/存储回放同走这一处。 */
export function normalizePlans(p: { question?: string; items?: Array<{ title: string; detail: string }>; recommended?: number; steps?: Array<{ question?: string; items?: Array<{ title: string; detail: string }>; recommended?: number }> }): PlansWizard {
  const steps: PlanStep[] = [];
  if (Array.isArray(p.steps) && p.steps.length) {
    for (const s of p.steps.slice(0, 4)) {
      steps.push({
        question: String(s.question || ''),
        items: (s.items || []).slice(0, 4),
        recommended: Number(s.recommended || 0),
        answer: '',
      });
    }
  }
  if (!steps.length && Array.isArray(p.items)) {
    steps.push({ question: String(p.question || ''), items: p.items.slice(0, 4), recommended: Number(p.recommended || 0), answer: '' });
  }
  // 时限随步数走：30s 打底、每多一步 +15s（4 步问完 30 秒根本不够·用户截图形态就是多步）
  const timeoutMs = 30_000 + Math.max(0, steps.length - 1) * 15_000;
  return { steps, current: 0, done: '', auto: false, at: Date.now(), timeoutMs, deadline: Date.now() + timeoutMs };
}
/** 老数据迁移闸口（2026-08-17 真机崩根因）：落库的老方案卡没有 steps 字段，深拷贝/序列化按老字段
 *  .items map 直接崩（Cannot read properties of undefined）。所有「进视图/落盘」的 plans 一律先过这一处：
 *  已是向导形态→深拷贝带过；老形态→归一成向导（chosen→done、auto 照带；从未作答的老卡给全新倒计时）。 */
export function migratePlansShape(p: NonNullable<ViewMessage['plans']>): ViewMessage['plans'] {
  if (Array.isArray(p.steps) && p.steps.length) {
    return {
      ...p,
      steps: p.steps.map((s) => ({
        question: String(s.question ?? ''),
        items: (s.items || []).map((i) => ({ title: String(i.title ?? ''), detail: String(i.detail ?? '') })),
        recommended: Number(s.recommended || 0),
        answer: s.answer || '',
      })),
    };
  }
  const w = normalizePlans({ question: p.question, items: p.items, recommended: p.recommended });
  if (p.chosen) {
    w.done = String(p.chosen);
    w.auto = !!p.auto;
  }
  return w as unknown as ViewMessage['plans'];
}

/** 把一条对话还原成"纯数据"（字符串/数字/纯数组），彻底剥掉 Vue 响应式 Proxy——
 *  否则结构化克隆可能抛 DataCloneError → 整次写入失败、所有对话都存不进去（血泪：刷新后整条对话消失）。
 *  同一份序列化既写本地缓存(IndexedDB)、也同步到服务端，保证两边一致。 */
/** 空助手气泡：没有正文、没有图/文件/文档、没有错误标记、也没有工具轨迹——落盘只会在对话里留一个空气泡。
 *  2026-10-20 真机审计：210 条会话里有 2 条各带一个这种气泡（生成中被停/占位没写回）。
 *  只判「纯空」：带 error（要显示报错）、带 tools（过程要留）、带 plans（卡片要留）的一律保留。 */
export function isEmptyAssistantMessage(m: { role?: string; content?: unknown; images?: unknown[]; videos?: unknown[]; docs?: unknown[]; files?: unknown[]; error?: boolean; tools?: unknown[]; plans?: unknown; codingPlan?: unknown[]; sources?: unknown[]; feedback?: unknown }): boolean {
  if (m?.role !== 'assistant') return false;
  if (String(m.content ?? '').trim()) return false;
  if (m.images?.length || m.videos?.length || m.docs?.length || m.files?.length) return false;
  if (m.error) return false;
  if (m.tools?.length) return false;
  if (m.plans) return false;
  if (m.codingPlan?.length) return false;
  // 2026-10-20（铁律 0 复查）：「依据来源」与「赞/踩」也是有信息量的——只带这两样的助手消息同样不能丢。
  if (m.sources?.length) return false;
  if (m.feedback) return false;
  return true;
}

// IndexedDB 不能克隆 Vue 的响应式对象，历史记录也只保留明确的公开字段。
export function copyReplyModel(value?: ReplyModel): ReplyModel | undefined {
  if (!value || typeof value.model !== 'string' || !value.model || typeof value.provider !== 'string') return;
  return { model: value.model, provider: value.provider, ...(value.fallback === true && { fallback: true }) };
}

export function serializeConv(c: Conversation) {
  return {
    id: String(c.id ?? ''),
    title: String(c.title ?? ''),
    renamed: !!c.renamed,
    pinned: !!c.pinned,
    updatedAt: Number(c.updatedAt) || Date.now(),
    revision: typeof c.revision === 'number' ? c.revision : undefined,
    messageTombstones: c.messageTombstones?.length ? c.messageTombstones.map((t) => ({ ...t })) : undefined,
    messages: (c.messages || []).filter((m) => !isEmptyAssistantMessage(m)).map((m) => ({
      id: typeof m.id === 'string' ? m.id : undefined,
      role: m.role,
      content: typeof m.content === 'string' ? m.content : '',
      images: Array.isArray(m.images)
        ? m.images.filter((s) => typeof s === 'string').map((s) => String(s))
        : undefined,
      // 与 images 同下标的图片文件名（多图角色推断用）：必须一起落盘，否则刷新后重发就分不清哪张是 LOGO 了。
      imageNames: Array.isArray(m.imageNames)
        ? m.imageNames.map((s) => String(s ?? ''))
        : undefined,
      videos: Array.isArray(m.videos)
        ? m.videos.filter((s) => typeof s === 'string').map((s) => String(s))
        : undefined,
      // AI 生成的可下载文档（小 URL + 文件名）要持久化，刷新后下载卡片还在。
      docs: m.docs?.length
        ? m.docs.map((d) => ({
            url: String(d.url ?? ''),
            name: String(d.name ?? ''),
            mime: d.mime ? String(d.mime) : undefined,
            ext: d.ext ? String(d.ext) : undefined,
            savedPath: d.savedPath ? String(d.savedPath) : undefined,
          }))
        : undefined,
      // 附件要持久化（否则刷新后用户消息上的音频卡/转写字幕会丢）：只留小字段——
      // 文件名/类型、转写出的文字(text)、音视频同源URL(mediaUrl)；**刻意不存** dataUrl（原始文件 base64 太大、会撑爆库，只为本次发送用一次）。
      files: m.files?.length
        ? m.files.map((f) => ({
            name: String(f.name ?? ''),
            mime: String(f.mime ?? ''),
            text: f.text ? String(f.text) : undefined,
            mediaUrl: f.mediaUrl ? String(f.mediaUrl) : undefined,
          }))
        : undefined,
      at: typeof m.at === 'number' ? m.at : undefined,
      replyModel: copyReplyModel(m.replyModel),
      firstDeltaMs: typeof m.firstDeltaMs === 'number' && m.firstDeltaMs >= 0 ? m.firstDeltaMs : undefined,
      // T115：作业 id 要落盘——服务端权威落库与本地 PUT 靠它对齐同一条助手消息，漏了它刷新后会冒出第二条。
      jobId: typeof m.jobId === 'string' && m.jobId ? m.jobId : undefined,
      // ★ T116：中途补充标记要落盘——服务端会话库、本地快照、idb 三处都得有它，
      //   否则刷新/换设备后这几条补充退化成普通用户气泡（分不清是补充还是新任务）。
      steer: m.steer ? true : undefined,
      // 出错标记要持久化：否则刷新后只剩"⚠️…"正文、却没了 error 标记，重连守卫会把它当"真回答"而跳过重连→
      // 在飞作业明明还在跑却接不回来、错误赖着不走（血泪：用户"刷新还丢"的真凶就是这里漏存 error）。
      error: m.error ? true : undefined,
      errorDetail: m.error && m.errorDetail ? String(m.errorDetail) : undefined,
      stoppedByUser: m.stoppedByUser ? true : undefined,
      // 运行轨迹（13 篇）：工具调用记录持久化；落盘即视为已完成，避免刷新后空转转圈。
      tools: m.tools?.length
        ? m.tools.map((t) => ({
            name: String(t.name ?? ''),
            summary: t.summary != null ? String(t.summary) : undefined,
            done: true,
            dryRun: t.dryRun ? true : undefined,
          }))
        : undefined,
      // 赞/踩反馈（13 篇五）：落盘并同步到服务端（按用户隔离），换机/刷新都在；只存约束过的小字段。
      feedback:
        m.feedback && (m.feedback.rating === 'up' || m.feedback.rating === 'down')
          ? {
              rating: m.feedback.rating,
              reason: m.feedback.reason ? String(m.feedback.reason).slice(0, 200) : undefined,
              at: Number(m.feedback.at) || Date.now(),
            }
          : undefined,
      // ★ 模块H·依据来源（开发文档 §10.5/§10.6）：检索来源 + 本地检索统计要持久化——刷新后「依据来源」面板仍在
      //   （用户 2026-06-30 实机「刷新后依据来源不见了」的真凶＝这里漏存；类型注释写了"持久化"却从未真落盘）。
      //   剥成纯数据（字符串/数字/布尔），防 Vue 响应式 Proxy 触发 DataCloneError 连累整次写库。
      sources: m.sources?.length
        ? m.sources.map((s) => ({
            source: String(s.source ?? ''),
            ref: String(s.ref ?? ''),
            score: typeof s.score === 'number' ? s.score : undefined,
            title: s.title ? String(s.title) : undefined,
            // 记忆条目的时效小标签（一事一议·某事 / 有效到某天）：2026-09-21 后端就带了、界面也会画，这里漏存——刷新后就没了（2026-09-25 补）
            note: s.note ? String(s.note) : undefined,
          }))
        : undefined,
      sourceStats: m.sourceStats
        ? {
            mem: Number(m.sourceStats.mem) || 0,
            kb: Number(m.sourceStats.kb) || 0,
            skill: Number(m.sourceStats.skill) || 0,
            memTruncated: !!m.sourceStats.memTruncated,
            kbTruncated: !!m.sourceStats.kbTruncated,
            empty: !!m.sourceStats.empty,
          }
        : undefined,
      // 本轮自动应用了哪些技能（名+理由+置信度）、是否编程模式：同属"类型注释写了持久化却漏存"，一并补齐。
      skills: m.skills?.length
        ? m.skills.map((s) => ({
            name: String(s.name ?? ''),
            reason: String(s.reason ?? ''),
            confidence: s.confidence ? String(s.confidence) : undefined,
            nameOnly: s.nameOnly ? true : undefined,
          }))
        : undefined,
      coding: m.coding ? { signal: m.coding.signal ? String(m.coding.signal) : undefined } : undefined,
      // 极简模式标记（2026-08-21）：该回复是极简态下发的就持久化——刷新后「极简」角标仍在。
      minimal: m.minimal ? true : undefined,
      codingPlan: m.codingPlan?.length
        ? m.codingPlan.map((s) => ({ text: String(s.text ?? ''), status: String(s.status ?? 'pending'), note: s.note ? String(s.note) : undefined }))
        : undefined,
      codingPlanKind: m.codingPlanKind ? String(m.codingPlanKind) : undefined,
      // 计划终态时刻/挂出时刻（OA-20260819-01）：持久化让刷新后计时仍冻结在终态、不回退不重启
      codingPlanEndedAt: typeof m.codingPlanEndedAt === 'number' ? m.codingPlanEndedAt : undefined,
      codingPlanStartedAt: typeof m.codingPlanStartedAt === 'number' ? m.codingPlanStartedAt : undefined,
      delegateProgress: m.delegateProgress?.length
        ? m.delegateProgress.map((t) => ({ title: String(t.title ?? ''), status: String(t.status ?? 'doing'), note: t.note ? String(t.note) : undefined, elapsed: typeof t.elapsed === 'number' ? t.elapsed : undefined }))
        : undefined,
      delegateKind: m.delegateKind ? String(m.delegateKind) : undefined,
      plans: m.plans ? (() => {
        // 同一闸口先归一成向导形态再落盘（2026-08-17 真机崩根因：老代码按老字段 .items map，
        // 向导形态没有 items → 存盘即崩；且 steps 被掐掉→刷新后只剩首步）。legacy 三字段照写给服务端老类型。
        const wiz = migratePlansShape(m.plans) as unknown as PlansWizard;
        const first = wiz.steps[0] || { question: '', items: [], recommended: 0, answer: '' };
        return {
          question: String(first.question || ''),
          items: first.items.map((i) => ({ title: String(i.title ?? ''), detail: String(i.detail ?? '') })),
          recommended: Number(first.recommended || 0),
          chosen: wiz.done ? String(wiz.done) : undefined,
          auto: !!wiz.auto,
          at: wiz.at,
          steps: wiz.steps.map((s) => ({
            question: String(s.question ?? ''),
            items: s.items.map((i) => ({ title: String(i.title ?? ''), detail: String(i.detail ?? '') })),
            recommended: Number(s.recommended || 0),
            answer: s.answer ? String(s.answer) : undefined,
          })),
          current: wiz.current,
          done: wiz.done || undefined,
          timeoutMs: wiz.timeoutMs,
          deadline: wiz.deadline,
        };
      })() : undefined,
      codingVerify: m.codingVerify ? { cmd: String(m.codingVerify.cmd ?? ''), ok: !!m.codingVerify.ok } : undefined,
      codingSummary: m.codingSummary
        ? {
            total: Number(m.codingSummary.total || 0),
            done: Number(m.codingSummary.done || 0),
            failed: Number(m.codingSummary.failed || 0),
            media: m.codingSummary.media ? Number(m.codingSummary.media) : undefined,
            mediaByKind: m.codingSummary.mediaByKind && typeof m.codingSummary.mediaByKind === 'object' ? { ...m.codingSummary.mediaByKind } : undefined,
            checkup: m.codingSummary.checkup
              ? { ok: !!m.codingSummary.checkup.ok, issues: (m.codingSummary.checkup.issues || []).map((i) => ({ file: String(i.file ?? ''), problem: String(i.problem ?? '') })) }
              : undefined,
            files: (m.codingSummary.files || []).map((f) => ({ path: String(f.path ?? ''), op: String(f.op ?? 'edit') })),
          }
        : undefined,
      filesChanged: m.filesChanged?.length
        ? m.filesChanged.map((f) => ({ path: String(f.path ?? ''), op: String(f.op ?? 'edit'), backup: f.backup ? String(f.backup) : undefined, backup2: f.backup2 ? String(f.backup2) : undefined, ...(typeof f.at === 'number' ? { at: f.at } : {}) }))
        : undefined,
      shellRuns: m.shellRuns?.length
        ? m.shellRuns.map((r) => ({ cmd: String(r.cmd ?? ''), code: Number(r.code ?? -1), cwd: String(r.cwd ?? ''), out: String(r.out ?? ''), err: String(r.err ?? ''), saved: String(r.saved ?? ''), ...(r.hint ? { hint: String(r.hint) } : {}) }))
        : undefined,
    })),
  };
}

/**
 * 只序列化元数据、不带 messages 字段（T55 懒加载：没打开过的会话，内存里没有消息体）。
 * 服务端约定：缺 messages＝元数据级更新（改名 / 置顶），原消息保留；带空数组＝有意清空——所以「没加载」绝不能序列化成空数组。
 * 本地缓存写桩（writeConversations）与推服务端（pushConvToServer）共用这一份。2026-09-17 修：推服务端那一路此前按全量序列化成空数组，
 *   侧栏给没打开过的对话改名 / 置顶，服务端这条对话的消息就被清空了（本机缓存还在、当场看不出，换机 / 清缓存后才发现是空的）。
 */
export function serializeConvMeta(c: Conversation): Omit<ReturnType<typeof serializeConv>, 'messages'> {
  const { messages, ...meta } = serializeConv({ ...c, messages: [] });
  void messages; // 刻意丢掉：缺位＝未加载（≠ 空对话）
  return meta;
}

/** 深拷贝消息（含 images/files/tools 数组），切断引用别名——防止图片/内容串到别的对话记录。 */
export function cloneMessages(msgs: ViewMessage[]): ViewMessage[] {
  return msgs.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    images: m.images ? [...m.images] : undefined,
    imageNames: m.imageNames ? [...m.imageNames] : undefined, // 与 images 同下标的文件名，深拷贝一起走（切对话/刷新不丢）
    videos: m.videos ? [...m.videos] : undefined,
    docs: m.docs ? m.docs.map((d) => ({ ...d })) : undefined,
    files: m.files ? m.files.map((f) => ({ ...f })) : undefined,
    tools: m.tools ? m.tools.map((t) => ({ ...t })) : undefined,
    at: m.at,
    replyModel: copyReplyModel(m.replyModel),
    firstDeltaMs: m.firstDeltaMs,
    jobId: m.jobId, // T115：作业 id 随消息深拷贝（切走切回/刷新后仍认得出是哪一轮产出的）
    // ★ T116：中途补充标记随消息深拷贝——漏了它，切走切回/刷新后「补充」小标与「已送达正在干活的 AI」提示全没了
    //   （与 sources/minimal 当年同款「写了持久化却从没真拷」的坑）。
    steer: m.steer,
    // 保留出错标记（否则深拷贝/落盘后 error 丢失→重连守卫误判"⚠️正文"为真回答而跳过重连）。
    error: m.error,
    errorDetail: m.errorDetail,
    stoppedByUser: m.stoppedByUser,
    // 赞/踩反馈随消息走（深拷贝/切换对话/重开都不丢，13 篇五）。
    feedback: m.feedback ? { ...m.feedback } : undefined,
    // ★ 模块H·依据来源 + 本轮自动应用技能 + 编程模式标识：随消息深拷贝，切换对话/重开/落盘都不丢。
    //   （用户 2026-06-30 实机「刷新后依据来源不见了」的真凶＝深拷贝与序列化都漏了这几个字段——
    //    类型注释明明写着"持久化（刷新后仍在）"，却从没真深拷贝/落盘，刷新一过 in-memory 的 sources 就没了。）
    sources: m.sources ? m.sources.map((s) => ({ ...s })) : undefined,
    sourceStats: m.sourceStats ? { ...m.sourceStats } : undefined,
    skills: m.skills ? m.skills.map((s) => ({ ...s })) : undefined,
    coding: m.coding ? { ...m.coding } : undefined,
    minimal: m.minimal, // 极简角标随消息深拷贝（切对话/刷新不丢·2026-08-21）
    // ★ 编程工作台（2026-07-22）：编程计划步骤 + 文件改动清单 同样随消息深拷贝/落盘（切换对话/刷新不丢）。
    codingPlan: m.codingPlan ? m.codingPlan.map((s) => ({ ...s })) : undefined,
    codingPlanKind: m.codingPlanKind,
    codingPlanEndedAt: m.codingPlanEndedAt, // 计划终态时刻随消息深拷贝（切对话/刷新不丢·计时保持冻结）
    codingPlanStartedAt: m.codingPlanStartedAt,
    delegateProgress: m.delegateProgress ? m.delegateProgress.map((t) => ({ ...t })) : undefined,
    delegateKind: m.delegateKind,
    plans: m.plans ? migratePlansShape(m.plans) : undefined,
    codingVerify: m.codingVerify ? { ...m.codingVerify } : undefined,
    codingSummary: m.codingSummary ? { ...m.codingSummary, files: (m.codingSummary.files || []).map((f) => ({ ...f })) } : undefined,
    filesChanged: m.filesChanged ? m.filesChanged.map((f) => ({ ...f })) : undefined,
    shellRuns: m.shellRuns ? m.shellRuns.map((r) => ({ ...r })) : undefined,
  }));
}
