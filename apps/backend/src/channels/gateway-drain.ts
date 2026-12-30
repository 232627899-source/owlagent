// ★通道补发消费公共件（T54·2026-09-03 四网关抽基座第一件）：此前「用户一来消息→把排队的定时产出补发出去」
// 这段同一逻辑在企微/钉钉/飞书/个人微信各抄一份（仅发送原语与文案口径不同）——改一处漏三处。
// 公共骨架：peek → 过期分流 → 同名折叠 → 逐条（组正文→分段发→落 out 记录→收集全量产物批次）
//          → 逐 item 详细反解/直推 → 发送成功才记送达并按 item ack/fail → 计数日志。
// 平台差异全在钩子：compose（正文口径）/ sendChunk（发送原语）/ recordOut（落记录口径）/ pushProducts（产物直推）。
// 企微是特殊形态（流式协议不能另发独立消息）：sendChunk 传「收集器」攒进本次回复、pushProducts 不传（完整批次带回、
// 尾段用同一 settlePendingProductBatches 决定发送与 ack/fail）。不自带整体 try/catch——调用方保持各自原有的兜底形态。
//
// ★T141「先发后删」（2026-09-05）：绝不再「取出即清空」——一条件只有真发出去了才 ack 出队；发失败 fail
// （attempts+1、原位保留，下次说话重来），连败到上限才归档原文（可回「补发」取回，一个字不丢）。

import {
  buildExpiredNotice,
  collapseSameJob,
  collapseSameJobEnabled,
  foldedDigest,
  latePrefix,
  pendingItemId,
  type PendingDeliveryStore,
  type PendingItem,
} from '../jobs/pending-delivery.js';
import type { ChannelProducts, PendingProductRef } from './channel-products.js';
import type { MediaStore } from '../media/store.js';
import type { MediaAccess } from '../media/access.js';
import {
  ackPendingProductBatches,
  settlePendingProductBatches,
  type PendingProductBatch,
} from './pending-product-delivery.js';
import { chunkText } from './wechat-text.js';
import type { createLogger } from '../core/logger.js';

/** 迟到多久才值得在正文前标一句（不足 1 小时的不啰嗦；到点即发的正常件绝不加噪音）。 */
const LATE_NOTE_MIN_MS = 3600_000;

export interface PendingDrainHooks {
  /** 媒体库（补发产物详细反解用；缺省时引用按读取异常留队，不能空结果 ack）。 */
  media?: MediaStore;
  /** 调用方已有鉴权上下文时透传；缺省按工作区从媒体属主名录推导。 */
  mediaAccess?: MediaAccess;
  /** 组装单条补发件的展示正文（含「【任务名】」头 / 只有文件时的来历交代文案——各家口径不同，调用方组好）。 */
  compose: (it: PendingItem) => string;
  /** 发一段文本（平台发送原语；企微传收集器把段攒进本次回复）。抛错＝这条没发出去：公共件据此 fail（原位保留）。 */
  sendChunk: (chunk: string) => Promise<void> | void;
  /** 段长上限（按平台限流口径）。 */
  chunkMax: number;
  /** 落一条 out 记录（钉钉/微信＝it.text 原样、飞书＝拼好的展示文本；不传＝不落记录（企微：正文前置进本次回复，已有一条 out））。 */
  recordOut?: (it: PendingItem, display: string) => void;
  /** 段间判停（连接已断/进程停 → 跳过剩余段；飞书用，其余家保持历史行为不判）。 */
  stopped?: () => boolean;
  /** 展示正文为空且没有产物引用的件整条跳过；有引用的空正文件仍须进入产物结算。 */
  skipEmpty?: boolean;
  /** 产物直推（详细反解后）；推成功才逐引用 markDelivered 并按 item 决定 ack/fail。
   *  不传＝完整批次交调用方处置（企微尾段调用同一共享 helper；旧 ack/fail 句柄仍受详细判定约束）。 */
  pushProducts?: (products: ChannelProducts) => Promise<void | { ok: boolean }>;
  /** 计数日志尾缀（默认「待发定时任务产出」；飞书用「待发产出」）。 */
  logTail?: string;
  /** ★T141：归档一条旧份时往其来源任务补记一条运行历史笔记（noteRun·不计运行次数）。不传＝不记，零回归。 */
  noteJobRun?: (it: PendingItem, note: string) => void;
  /** ★T147：这一轮只消费满足谓词的件（企微重连补推只碰「无产物引用」的纯文本件——产物直发要真实 req_id，
   *  重连时没有，伪造＝谎称已发）。被筛掉的件**原位不动**（不 ack、不 fail、不归档），下一轮照旧。不传＝全收，零回归。 */
  pick?: (it: PendingItem) => boolean;
}

export interface PendingDrainResult {
  /** 兼容旧调用方的未送达引用列表；实际结算以 productBatches 的全量引用为准。 */
  queuedProductRefs: PendingProductRef[];
  /** 每个正文已发送的 item 及其全部产物引用，供企微尾段调用同一结算 helper。 */
  productBatches: PendingProductBatch[];
  /** 企微形态专用：产物**真发成功后**调这个，公共件才记送达并把对应件移出队列（先发后删）。 */
  ackProducts: () => void;
  /** 企微形态专用：产物没发出去调这个——引用留在队列、attempts+1，下次说话重来（绝不谎称已发）。 */
  failProducts: (err: string) => void;
  /** 本轮过期归档条数（原文全在归档）。 */
  expiredCount: number;
  /** 本轮被同名折叠归档的旧份条数。 */
  collapsedCount: number;
  /** 本轮真发出去的件数。 */
  keptCount: number;
}

/** 消费一个「用户::平台」的补发队列（调用方先 has() 判空再进来；T141 起先发后删、发成功才出队）。 */
export async function drainPendingDeliveries(
  pending: PendingDeliveryStore,
  workspaceKey: string,
  platform: string,
  label: string,
  log: ReturnType<typeof createLogger>,
  hooks: PendingDrainHooks,
): Promise<PendingDrainResult> {
  const now = Date.now();
  const all = pending.peek(workspaceKey, platform);
  const queuedProductRefs: PendingProductRef[] = [];
  const productBatches: PendingProductBatch[] = [];
  let expiredCount = 0;
  let collapsedCount = 0;
  let keptCount = 0;

  // 发一段展示文本；全部段都发出去才算 true（任何一段抛错/被判停都算没发成）。
  const sendAll = async (display: string): Promise<{ ok: boolean; err?: string }> => {
    for (const chunk of chunkText(display, hooks.chunkMax)) {
      if (hooks.stopped?.()) return { ok: false, err: '连接已断或已停止' };
      try {
        await hooks.sendChunk(chunk);
      } catch (e) {
        return { ok: false, err: (e as Error).message };
      }
    }
    return { ok: true };
  };

  // ① 过期分流：放太久的件不再自动推原文，**原文全部进归档**（回「补发」/「全部补发」随时取回全文）。
  const live: PendingItem[] = [];
  const dead: PendingItem[] = [];
  for (const it of all) (it.expiresAt && it.expiresAt <= now ? dead : live).push(it);
  // ★T147：pick 只筛「这一轮要不要碰」；**绝不用在 dead / unannounced 上**——过期归档与合并交代是「绝不失声」红线，任何情况下都照跑。
  const picked = hooks.pick ? live.filter((it) => hooks.pick!(it)) : live;
  for (const it of dead) {
    pending.archive(workspaceKey, platform, pendingItemId(it), 'expired');
    expiredCount += 1;
    hooks.noteJobRun?.(it, '这份产出放久了没直接补发，原文已进归档（回「补发」可取回全文）');
  }

  // ② 合并提示：把**所有还没跟用户交代过**的归档件（这一轮刚过期的 + 启动期一次性归档的 + 连败放弃的 +
  //    队列排满被挤出的）合成一句「哪几份、为什么、怎么取回」。发成功才标已交代——发不出去就留着下次再说，
  //    绝不出现「悄悄归档、用户永远不知道」。
  const unannounced = pending.listUnannounced(workspaceKey, platform);
  if (unannounced.length) {
    const r = await sendAll(buildExpiredNotice(unannounced));
    if (r.ok) pending.markAnnounced(workspaceKey, platform, unannounced.map((it) => pendingItemId(it)));
    else log.warn(`${label}归档件合并提示没发出去（下次说话再说一遍·绝不失声）：${r.err ?? ''}`);
  }

  // ③ 同名折叠：同一条定时任务的多份产出只推最新那份全文，旧份各留一行摘要 + 全文进归档（折叠也不丢字）。
  //    关掉（OWLAGENT_PENDING_COLLAPSE_SAME_JOB=0）即回老行为：旧份也各推一份全文。
  const collapsed = collapseSameJobEnabled()
    ? collapseSameJob(picked, now)
    : { keep: picked, folded: [] as PendingItem[], digest: '', foldedBy: {} as Record<string, PendingItem[]> };

  // ④ 逐条「先发后删」。产物按 item 留批，后续由共享结算路径逐项决定 ack/fail。
  for (const it of collapsed.keep) {
    const id = pendingItemId(it);
    const body = hooks.compose(it);
    const hasRefs = !!it.files?.length;
    if (hooks.skipEmpty && !body.trim() && !hasRefs) {
      pending.ack(workspaceKey, platform, [id]); // 没有正文也没有产物的空件保持历史行为
      continue;
    }
    const olds = collapsed.foldedBy[id] || [];
    // 迟到就如实标注「本应哪天到点、迟了多久」，绝不假装准时。
    const late = now - it.at >= LATE_NOTE_MIN_MS ? `（${latePrefix(it.at, now)}）\n` : '';
    const digest = olds.length ? `\n\n${foldedDigest(olds)}` : '';
    const display = late + body + digest;
    const r = hooks.skipEmpty && !display.trim() ? { ok: true } : await sendAll(display);
    if (!r.ok) {
      pending.fail(workspaceKey, platform, id, r.err || '发送失败');
      log.warn(`${label}补发一条没发出去（原位保留、下次说话重来）：${r.err ?? ''}`);
      continue;
    }
    keptCount += 1;
    hooks.recordOut?.(it, display);
    // 旧份**在最新那份真发出去之后**才归档：发不出去就都原位留着，绝不先把旧份收走。
    for (const f of olds) {
      pending.archive(workspaceKey, platform, pendingItemId(f), 'collapsed');
      collapsedCount += 1;
      hooks.noteJobRun?.(f, '同一条任务的旧份产出已折叠进归档（正文摘要随最新一份发出·回「补发」看全文）');
    }
    const refs = it.files?.length ? it.files : [];
    if (refs.length) {
      productBatches.push({ ownerId: id, refs });
      queuedProductRefs.push(...pending.filterUndelivered(refs));
    } else {
      pending.ack(workspaceKey, platform, [id]); // 无产物 → 正文发成功即出队
    }
  }

  // ⑤ 公共推送与企微尾段共用 settlePendingProductBatches：missing 可出队，denied/invalid/读取异常必留队。
  const settlementOptions = {
    pending,
    workspaceKey,
    platform,
    media: hooks.media,
    access: hooks.mediaAccess,
    batches: productBatches,
  };
  const ackProducts = (): void => {
    ackPendingProductBatches(settlementOptions);
  };
  const failProducts = (err: string): void => {
    for (const batch of productBatches) pending.fail(workspaceKey, platform, batch.ownerId, err);
  };
  if (hooks.pushProducts && productBatches.length) {
    try {
      const settled = await settlePendingProductBatches({
        ...settlementOptions,
        deliver: async (qp) => hooks.pushProducts!(qp),
      });
      for (const failure of settled.failed) {
        log.warn(`${label}补发产物未送达（${failure.ownerId}·留队列重试）：${failure.error}`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.warn(`${label}补发产物失败（不连累正常回复·引用留在队列下次重来）：${message}`);
      failProducts(message);
    }
  }
  if (all.length || unannounced.length) {
    log.info(
      `${label}补发了 ${keptCount} 条${hooks.logTail ?? '待发定时任务产出'}` +
      `${unannounced.length ? `（另有 ${unannounced.length} 条归档件已合并成一句如实交代）` : ''}` +
      `${expiredCount ? `（另有 ${expiredCount} 条过期归档）` : ''}${collapsedCount ? `（另有 ${collapsedCount} 条同名旧份折叠归档）` : ''}：${workspaceKey}`,
    );
  }
  return { queuedProductRefs, productBatches, ackProducts, failProducts, expiredCount, collapsedCount, keptCount };
}

/** 通用「【任务名】头 + 正文」组装（钉钉/微信口径：正文原样、空也照发）。 */
export function composePendingItem(it: PendingItem): string {
  return (it.name ? `【${it.name}】\n` : '') + (it.text || '');
}

/** 带文件交代文案的组装（飞书/企微口径）：正文空但带文件 → 给一句「早前任务的补发文件…」来历说明（文件不再莫名其妙出现）。 */
export function composePendingItemWithHint(it: PendingItem): string {
  return (it.text || '').trim()
    ? `${it.name ? `【${it.name}】\n` : ''}${it.text}`
    : it.files?.length
      ? `（早前任务的补发文件${it.name ? `「${it.name}」` : ''}——当时没能送达，这次一并给您）`
      : '';
}
