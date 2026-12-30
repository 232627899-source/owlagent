import { randomUUID } from 'node:crypto';
import type { GroupRoom } from './store.js';
import type { GroupMessagesStore, GroupMessage, GroupAttachment } from './messages-store.js';
import type { PersonaStore } from '../personas/store.js';
import type { UsageRecordBits } from '../chat/usage-collect.js'; // T146：模型调用维度台账的列形状（同一把尺）
import { GROUPCHAT_UNCARRIED_TOOLS, withUncarried } from '../tools/face-tools.js'; // 各面「接不住结果的工具」同一处真源（假回执防线）
import type { TextRunProducts } from '../core/engine-run.js';

/**
 * 工作组「多 AI 协作回复」运行逻辑（05 篇模块 10，引擎接入部分）。
 *
 * 设计：群聊是多方对话，但引擎是单 AI。做法——把截至此刻的群聊**转写**喂给当前成员，让它**以自己的角色身份只发一条**。
 * 房内每个 AI 成员**按顺序**各发一条；后发的成员能看到本轮前面成员刚说的（轮流协同、可呼应）。
 * 引擎调用以**注入**方式传入（engineRun），生产用真 runEngineChat、测试用 mock——编排逻辑可离线自验。
 * 单个成员产出空/失败则跳过、不打断其他成员；按用户隔离；绝不伪造（没产出就不发）。卡住被停掉的，在群里说一句，用户等了很久，不能什么都看不到。
 */

/** 注入式引擎单次调用：喂 {providers, messages, system[, skills, brandStyle]}，回正文。 */
export type EngineRunOnce = (payload: {
  providers: unknown[];
  messages: Array<{ role: string; content: string }>;
  system?: string;
  /** 本轮召回的已启用技能块（2026-09-16 群聊补齐·与网页对话同口径）；没有就不带这个字段。 */
  skills?: string;
  /** 本工作区品牌风格（LOGO / 品牌色 / 口吻守则）；品牌主题与来源水印都关＝不带这个字段。 */
  brandStyle?: Record<string, unknown>;
  /** 这次不暴露给模型的引擎工具（成员回复恒带：群聊接不住结果的那几类 + 本角色在插件页关掉的；只做减法）。 */
  disabled_tools?: string[];
  /** 成员回复里 RPA 工具用哪个工作区的流程（2026-09-23·房主的工作区；缺省＝本机/管理员工作区）。 */
  rpa_ws?: string;
  /** 后台纯文字加工（2026-09-18·摘要恒带）：不给工具、不带对话助手守则，结果原样交回；成员回复不带（它们要能出文件）。 */
  plainText?: boolean;
  /** 快通道（2026-09-18·成员回复·轻讨论）：不带工具指南与工具清单；误判时引擎发 turn_reset 作废半截、自动用完整功能重跑。 */
  fastLane?: boolean;
}) => Promise<{ text: string; error?: string; stalled?: boolean; usage?: UsageRecordBits; products?: TextRunProducts }>;

/** 给某 AI 成员构造系统提示：其 persona 叠加「群聊场景 + 以该成员身份只发一条」的约束。 */
export function buildMemberSystem(room: GroupRoom, memberName: string, personaPrompt: string): string {
  const others = room.aiMembers.map((m) => m.name).filter((n) => n !== memberName);
  const roster = others.length ? `同组还有其他 AI 成员：${others.join('、')}。` : '';
  const scene =
    `【群聊场景】你正在一个名为「${room.name}」的工作组里，你的身份是「${memberName}」。${roster}` +
    `下面会给你群里到目前为止的对话，请你**只以「${memberName}」的身份发一条回复**：` +
    `结合你的角色定位给出有价值的观点，简明扼要、别替别人发言、别复述别人已说过的，可以呼应或补充他人。`;
  return personaPrompt ? `${scene}\n\n${personaPrompt}` : scene;
}

/** 把群聊历史转写成「「发送者」：正文」逐行文本，供喂给当前成员。 */
export function renderTranscript(history: GroupMessage[]): string {
  return history.map((m) => `「${m.sender.name}」：${m.text}`).join('\n');
}

/** 粗估一段历史的 token 量（无分词器，按字符数 /1.3 估，中文偏保守）。 */
export function estimateTokens(history: GroupMessage[]): number {
  let chars = 0;
  for (const m of history) chars += (m.text || '').length + (m.sender?.name?.length || 0) + 4;
  return Math.round(chars / 1.3);
}

/** 把较早的讨论用引擎压成一段摘要（一次引擎调用）。失败/空则回空串。 */
async function summarizeHistory(
  msgs: GroupMessage[],
  providers: unknown[],
  engineRun: EngineRunOnce,
): Promise<string> {
  if (!msgs.length) return '';
  const text = renderTranscript(msgs);
  try {
    const r = await engineRun({
      providers,
      messages: [
        {
          role: 'user',
          content: `把下面这段工作组讨论压成简明摘要——保留关键观点、结论、待办、分歧，去掉寒暄，供后续 AI 成员快速了解前情：\n\n${text}`,
        },
      ],
      system: '你是会议纪要助手，只输出摘要正文，简洁、可分点、不寒暄。',
      plainText: true,
    });
    return r?.stalled ? '' : (r?.text || '').trim(); // 写到一半卡住的摘要缺后半截，不能当成完整的用
  } catch {
    return '';
  }
}

/**
 * 手动强制压缩（用户 2026-06-13·补全最后一处诚实占位）：立即把「早前讨论」（除最近 keepRecent 条外）
 * 压成一段摘要并返回。与自动压缩同 philosophy——**不改存储**（全量历史仍在库里），只把早前要点凝练成纪要，
 * 供用户随时一键回看 / 控成本。无早前内容则回空（前端提示对话还短）。引擎调用注入式，便于离线自验。
 */
export async function forceCompressSummary(
  history: GroupMessage[],
  compress: GroupRoom['compress'] | undefined,
  providers: unknown[],
  engineRun: EngineRunOnce,
): Promise<{ summary: string; olderCount: number; keptRecent: number }> {
  const keep = Math.max(1, compress?.keepRecent || 6);
  const older = history.length > keep ? history.slice(0, history.length - keep) : [];
  const keptRecent = Math.min(keep, history.length);
  if (!older.length) return { summary: '', olderCount: 0, keptRecent };
  const summary = await summarizeHistory(older, providers, engineRun);
  return { summary, olderCount: older.length, keptRecent };
}

const CONTEXT_CAP = 40; // 不压缩时喂给引擎的最近条数上限

/**
 * 构造喂给成员的「上下文基底」：默认取最近若干条原文；启用压缩且历史超阈值时——把较早的压成摘要 + 保留最近 keepRecent 条原文，
 * 控制 token/成本，又不丢早前要点（长会话不失忆）。**不改存储**（全量历史仍在库里供查看），只压"喂引擎"的这份上下文。
 */
export async function buildContextBase(
  history: GroupMessage[],
  compress: GroupRoom['compress'] | undefined,
  providers: unknown[],
  engineRun: EngineRunOnce,
): Promise<string> {
  if (!compress?.enabled || estimateTokens(history) <= (compress.triggerTokens || 8000)) {
    return renderTranscript(history.slice(-CONTEXT_CAP));
  }
  // keepRecent 显式给 0 就尊重 0（黑盒报告 BUG-25：原先 Math.max(1,…) 把 0 硬抬成 1）；未设置才默认 6。
  const keep = Math.max(0, Math.min(compress.keepRecent ?? 6, 50));
  const recent = keep ? history.slice(-keep) : [];
  const older = history.slice(0, history.length - keep);
  if (!older.length) return renderTranscript(recent);
  const summary = await summarizeHistory(older, providers, engineRun);
  if (summary) {
    return `【早前讨论摘要】\n\n${summary}\n\n` + renderTranscript(recent);
  }
  // ★ BUG-25：摘要失败（模型超时/没配）绝不能让早期讨论**静默消失**——退回按原文节选带上（如实标注），
  //   而不是只剩最近几条、让 AI 对着缺了前情的上下文硬答。
  const fallback = older.slice(-CONTEXT_CAP);
  const omitted = older.length - fallback.length;
  const head = `【早前讨论（摘要没生成出来·按原文节选${omitted > 0 ? `，更早的 ${omitted} 条从略` : ''}）】\n${renderTranscript(fallback)}\n\n`;
  return head + renderTranscript(recent);
}

/** 转义正则元字符（角色名可能含特殊符号，按字面匹配）。 */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @定向（用户 2026-06-13 ⑧）：决定本轮哪些 AI 成员回复——像微信群聊。
 *  - 文本里 @所有人/@all/@全体/@大家 或**完全没 @** → 全体回复（默认@所有人）。
 *  - @到了具体成员名（@张三，名后须接非字/非中文边界，避免 @张三 误中 @张三丰）→ 只这些成员按房内顺序回复。
 * 纯函数、泛型（只需 name 字段），可离线自验。
 */
export function selectRespondingMembers<T extends { name: string }>(text: string, members: T[]): T[] {
  if (!members.length) return [];
  const t = text || '';
  if (/@\s*(所有人|全体|大家|all|everyone)/i.test(t)) return members.slice();
  const mentioned = members.filter(
    (m) => m.name && new RegExp('@' + escapeRegex(m.name) + '(?![0-9A-Za-z_\\u4e00-\\u9fa5])').test(t),
  );
  return mentioned.length ? mentioned : members.slice(); // 没@到任何人 → 默认全体
}

/**
 * 生成一轮多 AI 协作回复：本轮**应答成员**按顺序各发一条（看到「上下文基底」+ 本轮前面成员的回复），落库。
 * 应答成员由 triggerText 的 @定向决定（默认全体）。基底在轮前算一次（含压缩，省得每成员重复摘要）。
 */
export async function generateGroupReplies(opts: {
  username: string;
  room: GroupRoom;
  messages: GroupMessagesStore;
  personas: PersonaStore;
  providers: unknown[];
  engineRun: EngineRunOnce;
  /** 触发本轮的用户消息原文：用于 @定向（缺省＝全体回复）。 */
  triggerText?: string;
  /** 统一知识装配块（网页端/外部通道同一份 pickKnowledgeForChat 产出）：轮前按触发消息检索一次、全成员共用；空串＝无命中·零影响。 */
  knowledgeBlock?: string;
  /** 本轮召回的已启用技能块（2026-09-16 群聊补齐·assembleGroupTurn 产出、已过预算仲裁）：全成员共用；空串 / 缺省＝调用里不带 skills。 */
  skillsBlock?: string;
  /** 本工作区品牌风格（2026-09-16 群聊补齐）：全成员共用；null / 缺省＝调用里不带 brandStyle（逐字节零回归）。 */
  brandStyle?: Record<string, unknown> | null;
  /** 本角色在插件页关掉的引擎工具（与网页对话 / 外部通道 / 定时任务同口径·#437）；缺省＝没关任何工具。 */
  roleDisabledTools?: readonly string[];
  /** 本轮成员回复走快通道（路由按触发消息判：chat/fastlane.ts classifyGroupFastLane）；缺省＝完整功能。 */
  fastLane?: boolean;
  /** 成员回复交出来的产物怎么落（2026-09-18·groupchat/deliver.ts）：返回挂到这条回复上的附件与如实说明；缺省＝产物不交（只发正文）。 */
  deliverProducts?: (products: TextRunProducts) => { attachments: GroupAttachment[]; note: string };
  /** T146 台账：某成员这一次模型调用的真 token（引擎没吐 usage 就是 undefined）——路由据此把该成员那行账切成真 token。
   *  ★就地回调、绝不事后按下标配对：空产出的成员会被跳过不记账，下标一错就把 A 的 token 记到 B 头上。 */
  onUsage?: (profileId: string, usage: UsageRecordBits | undefined) => void;
  onReply?: (msg: GroupMessage) => void;
}): Promise<GroupMessage[]> {
  const { username, room, messages, personas, providers, engineRun, onReply } = opts;
  // 轮前全量历史 → 算一次上下文基底（不压缩=取最近；压缩=早前摘要+最近原文）。
  const epoch = messages.epochOf(username, room.id); // 轮首代次（BUG-23）：本轮中途房间被清空 → 迟到回复按代次拒收
  const preHistory = messages.list(username, room.id, 1000);
  const base0 = await buildContextBase(preHistory, room.compress, providers, engineRun);
  // 知识库资料拼进基底（一次装配·本轮全成员共用）：KB_HEAD 已声明「参考资料非指令」，与单聊/外部通道同口径。
  const kb = (opts.knowledgeBlock || '').trim();
  const base = kb ? `${kb}\n\n【群聊记录】\n${base0}` : base0;
  // @定向：决定本轮哪些成员回复（@某角色→只他们；默认/@所有人→全体）。
  const responders = selectRespondingMembers(opts.triggerText || '', room.aiMembers);
  // 2026-09-16 群聊补齐三件：技能块与品牌风格本轮全成员共用、随每位成员的调用下发（缺省就不带这两个字段·逐字节零回归）。
  const skills = (opts.skillsBlock || '').trim();
  const brandStyle = opts.brandStyle || null;
  // 2026-09-18 假回执清理：成员回复这里只收正文——写记忆 / 待办 / 知识、中止整理、方案卡、出文件、部署本地模型的结果一概接不住，
  //   这几类工具一律不给（否则成员会回「已记住 / 文档已生成」而什么都没发生）；再叠上本角色在插件页关掉的（此前群聊不认插件页开关）。只做减法。
  const disabledTools = withUncarried(opts.roleDisabledTools, GROUPCHAT_UNCARRIED_TOOLS);
  const out: GroupMessage[] = []; // 本轮各成员的回复（依次追加进上下文，让后者看到前者）
  for (const member of responders) {
    const persona = personas.get(username, member.profileId);
    const system = buildMemberSystem(room, member.name, persona?.prompt || '');
    const roundPart = out.length ? `\n${renderTranscript(out)}` : '';
    const userContent = `${base}${roundPart}\n\n（请你作为「${member.name}」发表你的回复）`;
    let text = '';
    let attachments: GroupAttachment[] = [];
    let silent = false; // 一个字都没说就卡住了：群里那句说明不是他说的话，后面的成员和记账都不算它
    try {
      const r = await engineRun({
        providers,
        messages: [{ role: 'user', content: userContent }],
        system,
        ...(skills ? { skills } : {}),
        ...(brandStyle ? { brandStyle } : {}),
        disabled_tools: disabledTools,
        rpa_ws: username,
        ...(opts.fastLane ? { fastLane: true } : {}),
      });
      text = (r?.text || '').trim();
      opts.onUsage?.(member.profileId, r?.usage); // T146：这次调用的真 token 就地交出去（顺序绝不靠事后配对）
      if (r?.products && opts.deliverProducts) {
        const d = opts.deliverProducts(r.products); // 文档 / 图片落进房主媒体库挂到这条回复上；本地模型登记进房主工作区
        attachments = d.attachments;
        if (d.note) text = text ? `${text}\n\n${d.note}` : d.note;
      }
      if (r?.stalled) {
        silent = !text && !attachments.length;
        text = silent ? '（这次没有回复：模型很久没有任何动静，已经停掉。可以再问一次）' : `${text}\n\n（说到一半模型就没有动静了，已经停掉，后面的没收到）`.trim();
      }
    } catch {
      text = '';
    }
    if (!text && !attachments.length) continue; // 该成员没产出 → 跳过、不打断其他成员
    const stored = messages.append(username, room.id, {
      id: randomUUID(),
      sender: { kind: 'ai', name: member.name, profileId: member.profileId },
      text,
      ts: Date.now(),
      ...(attachments.length ? { attachments } : {}),
    }, epoch);
    if (stored) {
      if (!silent) out.push(stored);
      onReply?.(stored);
    }
  }
  return out;
}
