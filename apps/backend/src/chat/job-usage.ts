import { createLogger } from '../core/logger.js';
import type { UsageStore } from '../usage/store.js';
import { assembleAssistantReply, collectJobProducts } from './delivery.js';
import { extractThink, stripThink } from '../core/text-clean.js';
import type { UsageRecordBits } from './usage-collect.js'; // T146：模型调用维度台账的列形状（同一把尺）

const log = createLogger('chat-job-usage');

/**
 * 作业收尾的「记账 + 留痕」族（T117·2026-09-05 从 chat/jobs.ts 的 finish() 整段搬出）。
 * 搬出来是为了让「收尾要记什么」有个自己的地方：本卡起用量除产出字数/成败外还要带首响三段毫秒，
 * 会话日志的 turn.completed 也是同一时刻、同一批事件行算出来的——全部收在这一处，
 * jobs.ts 只留两行调用（同一逻辑只留一处）。
 */

/** 记账要用到的作业字段（结构类型：ChatJob 天然满足，免得两个模块互相 import 成环）。 */
export interface TurnUsageJob {
  username: string;
  workspaceKey: string;
  model: string;
  /** 缓冲的事件 JSON 行（不含 'data: ' 前缀）。 */
  lines: string[];
  /** 镜像作业：用量已由真实执行链归属，绝不重复记账。 */
  external?: boolean;
  /** T117：本轮装配/起作业两段毫秒（由 chat/routes.ts 起作业时带入；其它链路缺省）。 */
  timing?: { assembleMs: number; jobMs: number };
  /** T117：作业创建时刻（首事件毫秒＝firstEventAt - startedAt）。 */
  startedAt?: number;
  /** T117：引擎首个可见事件（delta/text/thinking/tool·9/27 起模型开始调工具也算）落线时刻，由 jobs.emit 用 isEngineFirstEvent 打点。 */
  firstEventAt?: number;
  /** T146：本轮每一次模型调用的 token/首字/回退跳数累加器（handleLine 拦下 usage 事件时喂进来）。
   *  ★刻意**不**从 job.lines 里捞：记账事件是纯服务端信号，压根不进 lines/不落盘（否则重放会重复计账）。 */
  usageAcc?: { toRecord(): UsageRecordBits; readonly any: boolean };
}

/**
 * 记一笔本轮用量：从缓冲事件统计产出字符 + 是否出错（即便客户端早断开也照常计入）。失败不影响主流程。
 * 镜像作业（external）不计：它只是把真实执行链的过程原样"直播"一遍，用量已由真实执行归属，绝不重复记账。
 */
export function recordTurnUsage(usage: UsageStore | undefined, job: TurnUsageJob): void {
  if (!usage || job.external) return;
  try {
    let outChars = 0;
    let ok = true;
    for (const line of job.lines) {
      try {
        const o = JSON.parse(line) as { type?: string; text?: string };
        if (o.type === 'delta' && o.text) outChars += o.text.length;
        else if (o.type === 'error') ok = false;
      } catch {
        /* 跳过 */
      }
    }
    // T117 首响三段（只记毫秒·绝不记内容）：装配/起作业由 routes 带入，首事件由 jobs.emit 按引擎口径打点。
    //   ★没量到就一列都不落（老数据形态一字不变），绝不用 0 冒充「很快」。
    const firstEventMs =
      job.firstEventAt && job.startedAt && job.firstEventAt >= job.startedAt ? job.firstEventAt - job.startedAt : undefined;
    // T131：账记在**账号**头上（job.username 本就是账号名，无需反查），工作区键与来源另存两列——
    //   分账按客户对账，角色维度照样看得出来。
    // T146 模型调用维度：token / 首字 / 本轮调了几次模型 / 回退到第几跳——**采集不到的列一个都不落**
    //   （绝不用 0 冒充真值让报表对不上账单）；outChars 字符口径**照旧保留**，两把尺并存。
    //   model 以**真正跑的那家**为准（回退换家后不是 job.model 那家了）——要和服务商账单对得上。
    const { model: realModel, ...tok } = job.usageAcc?.toRecord() || {};
    usage.record(job.username, {
      model: realModel || job.model,
      outChars,
      ok,
      workspaceKey: job.workspaceKey,
      source: 'chat',
      ...(job.timing ? { assembleMs: job.timing.assembleMs, jobMs: job.timing.jobMs } : {}),
      ...(firstEventMs != null ? { firstEventMs } : {}),
      ...tok,
    });
  } catch (e) {
    log.warn('用量记账失败：' + (e as Error).message);
  }
}

/**
 * ★ 黑盒报告 BUG-06：日志原先不记最终正文与产物——「可回放事件流」缺了最关键的一段。
 * 收尾补记 turn.completed 用的那份记录：完整正文（封顶 6 万字符防巨档）+ 产物清单 + 成败。
 * T115：正文与产物都走共用真源（assembleAssistantReply / collectJobProducts）——与权威落库同一把尺，
 * 绝不各写一份各漏一截。纯函数、不抛（调用方在 try 里再兜一层）。
 */
export function turnCompletedRecord(lines: string[]): {
  text: string;
  truncated: boolean;
  /** 模型写在正文里的思考过程（<think>…</think>）单独放这儿——正文只留给用户看的（2026-09-27 云端自检 F-11：思考与正文混在
   *  一个 text 里，搜日志满屏英文思考，长思考还会把真正的回答挤出 6 万字的封顶）。一个字不丢，只是分开放。 */
  think?: string;
  thinkTruncated?: boolean;
  products: Array<Record<string, unknown>>;
  error?: string;
} {
  const raw = assembleAssistantReply(lines);
  const think = extractThink(raw);
  const text = think ? stripThink(raw) : raw;
  const prod = collectJobProducts(lines);
  const products: Array<Record<string, unknown>> = [
    ...prod.docs.map((d) => ({ type: 'file', name: d.name })),
    ...prod.images.map(() => ({ type: 'image', name: '' })),
    ...prod.videos.map(() => ({ type: 'video', name: '' })),
  ];
  let failed = '';
  for (const line of lines) {
    if (!line.includes('"error"')) continue; // 便宜预筛
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      if (o.type === 'error') failed = String(o.error || o.text || '出错').slice(0, 500);
    } catch { /* 跳过 */ }
  }
  return {
    text: text.slice(0, 60_000),
    truncated: text.length > 60_000,
    ...(think ? { think: think.slice(0, 60_000), ...(think.length > 60_000 ? { thinkTruncated: true } : {}) } : {}),
    products,
    error: failed || undefined,
  };
}
