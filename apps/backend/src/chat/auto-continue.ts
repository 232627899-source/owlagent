import { routingZh } from '../core/routing-zh.js';

/**
 * 服务端自动续跑（2026-10-21·目标：彻底解决「任务没做完就停下」）。
 *
 * 为什么放服务端：前端那套只在标签页开着时有效；云服务器上用户关了页面任务就断。收尾路径在服务端，
 *   由它判断「计划还没做完」并就地再起一轮引擎，**不发出 end**——前端看到的是同一条回复继续往下长。
 *
 * 三条边界（宁可停，也不乱跑）：
 *   · 用户主动停止 / 本轮报错 / 非对话作业 → 不续；
 *   · 计划里没有未完成步骤 → 不续（正常收尾）；
 *   · 最多 3 轮（沿用前端同一口径），到顶照常收尾并如实说明。
 */
export interface ServerAutoContinueInput {
  /** 计划里仍未完成的步骤数（0＝做完了/没有计划）。 */
  openSteps: number;
  /** 这一条对话已经自动续跑过几轮。 */
  rounds: number;
  /** 上限（默认 3）。 */
  maxRounds?: number;
}

export function shouldServerAutoContinue(i: ServerAutoContinueInput): boolean {
  if (i.openSteps <= 0) return false;
  return i.rounds < (i.maxRounds ?? 3);
}

/** 给模型的续跑指令（与前端 autoContinue.ts 同一口径：小批、先更新计划、做完汇总）。 */
export function serverContinuationText(round: number, maxRounds = 3): string {
  return `（系统自动续跑 ${round}/${maxRounds}）继续完成计划里还没做完的步骤：`
    + '不要重做已经完成的批次；这一轮只做一小批（约 5~10 个），做完立刻用 coding_plan 更新状态再往下做；'
    + '全部做完给一句汇总（做成了什么、还剩什么）。';
}

/** 从作业事件流里取**最后一份** coding_plan，数出未完成的步骤（doing/pending/unchecked/'' 都算）。 */
/** 无快照与已完成必须区分，只有前者才能查历史计划。 */
export function currentPlanOpen(lines: string[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line?.includes('"coding_plan"')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; steps?: Array<{ status?: unknown }> };
      if (ev?.type === 'coding_plan' && Array.isArray(ev.steps)) return openStepsOfPlan(ev.steps);
    } catch { /* 忽略断行，继续找上一个有效快照 */ }
  }
  return undefined;
}

export function openPlanStepsFromLines(lines: string[]): number {
  return currentPlanOpen(lines) ?? 0;
}

/** 续跑的对话历史：原有 messages + 上一轮的助手正文 + 续跑指令（纯函数，便于单测）。 */
export function withContinuation(messages: Array<{ role: string; content: string }>, lastAssistant: string, text: string, originalCount = messages.length): Array<{ role: string; content: string }> {
  const out = messages.slice(0, originalCount);
  if (lastAssistant && lastAssistant.trim()) out.push({ role: 'assistant', content: lastAssistant });
  out.push({ role: 'user', content: text });
  return out;
}

/**
 * 从**已存进会话的那份计划**数未完成步（2026-10-21 真机补洞）：服务端续跑原先只看本作业事件流里的 coding_plan，
 *   可计划是**跨作业落盘**的——这一轮模型没重新发计划时，流里就没有 coding_plan，续跑会误判「做完了」。
 *   传进来的就是最后一条带计划的助手消息（找不到传 undefined）。
 */
export function planOpenFromStored(messages: Array<{ role?: string; codingPlan?: Array<{ status?: unknown }> }> | undefined): number {
  if (!Array.isArray(messages)) return 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant' || !Array.isArray(m.codingPlan)) continue;
    return openStepsOfPlan(m.codingPlan);
  }
  return 0;
}

/**
 * 从 mark 之后数「工具调用」事件（2026-10-21）：续跑最怕的不是崩，而是**空转**——
 *   模型每轮只回一句「收到」、一个工具都不调，3 轮预算转眼就烧完、任务却没动。
 *   规则：已经续过至少一轮、且这一轮零工具调用 → 不再续（把问题交还给人，而不是陪着空转）。
 */
export function countToolCallsSince(lines: string[], mark: number): number {
  let n = 0;
  for (let i = Math.max(0, mark); i < lines.length; i++) {
    if (!lines[i]?.includes('"tool"')) continue;
    try { if (JSON.parse(lines[i])?.type === 'tool') n += 1; } catch { /* 截断事件不计 */ }
  }
  return n;
}

/**
 * 用户明确说「先到这」时**不要再自动续**（2026-10-21）：计划没做完但人已经喊停，
 * 服务端还接着跑就是抢控制权。只认**明确**的收束语，绝不靠猜（宁可不续，也不自作主张）。
 * 判据：最后一条用户消息里出现「先这样 / 就到这里 / 先到这 / 别做了 / 不用做了 / 停止」这类收束说法。
 */
export function userAskedToStop(text: string | undefined | null): boolean {
  const t = String(text || '').trim();
  if (!t || t.length > 200) return false; // 长文里的只言片语不算（避免误判）
  const directive = routingZh(t.replace(/「[^「」]*」|『[^『』]*』|“[^“”]*”|"[^"]*"|\x60[^\x60]*\x60/g, ' '));
  return /(先这样|就到这里|先到这|别做了|不用做了|不要做了|停止吧|先停下|到此为止)/.test(directive)
    || /^(?:(?:请|麻烦|帮我|先|立即|现在|马上)\s*)*(?:暂停|停止|终止|取消)(?:执行|自动续跑|继续)?(?:这个|当前|目前|本次|所有)?的?(?:任务|操作|工作|生成|运行|处理)?(?:吧|了)?[，,。！! ]*$/.test(directive);
}

/**
 * 一次续跑要重发多少字（2026-10-21）：云上首响 33~100 秒，预填充几乎全在这份 payload 上。
 *   续跑每轮都重发整段历史——先把它量出来，才谈得上怎么省（省之前先有数）。
 */
export function payloadChars(messages: Array<{ content?: unknown }> | undefined): number {
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) {
    const c = m?.content;
    if (typeof c === 'string') n += c.length;
    else if (Array.isArray(c)) for (const part of c) { const t = (part as { text?: unknown })?.text; if (typeof t === 'string') n += t.length; }
  }
  return n;
}

/**
 * 这轮的错误是不是「临时的」？（2026-10-21）云上日志里见过 502 Bad Gateway / socket hang up 这类——
 *   模型连接断一下就把任务判死，太亏。只认**明确的**传输层/网关类字样，权限、参数、工具拒绝一概不算。
 *   调用方据此决定「给一次接续机会」还是「如实报错收尾」。
 */
export function isTransientEngineError(text: string | undefined | null): boolean {
  const t = String(text || '');
  if (!t) return false;
  return /(502|503|504|bad gateway|gateway time-?out|service unavailable|ECONNRESET|ECONNABORTED|ETIMEDOUT|socket hang up|network error|fetch failed|timed out|timeout|连接被重置|连接超时)/i.test(t);
}

/** 从事件流里挑出「错误行的文字」（只看含 \"error\" 的行，别的行一律忽略）。 */
export function errorLinesText(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (!line.includes('"error"')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; error?: unknown };
      if (ev.type === 'error' && typeof ev.error === 'string') out.push(ev.error);
    } catch { /* 非 JSON 行：忽略 */ }
  }
  return out;
}
/** 从一份计划快照数「还没做完」的步骤（通道侧与对话侧同一把尺）。 */
export function openStepsOfPlan(steps: Array<{ status?: unknown }> | undefined): number {
  if (!Array.isArray(steps)) return 0;
  let n = 0;
  for (const st of steps) {
    const s = String(st?.status ?? '');
    if (s === 'doing' || s === 'pending' || s === 'unchecked' || s === '') n += 1;
  }
  return n;
}

/**
 * 这一轮是不是「模型单次调用挂死、引擎主动要求整轮重跑」？（2026-10-21）
 *   引擎在单次模型调用越过 300 秒墙钟时发 recoverable_restart 并以 75（EX_TEMPFAIL）退出——
 *   通道侧与定时任务早就会自动重跑，**网页对话此前没有**：一个慢调用就把整条任务判死。
 *   判据：退出码 75，或事件流里出现过 recoverable_restart。
 */
export function isRecoverableRestart(lines: string[], code: number | null | undefined): boolean {
  if (code === 75) return true;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]?.includes('"recoverable_restart"')) continue;
    try { if (JSON.parse(lines[i])?.type === 'recoverable_restart') return true; } catch { /* 只认完整事件 */ }
  }
  return false;
}
