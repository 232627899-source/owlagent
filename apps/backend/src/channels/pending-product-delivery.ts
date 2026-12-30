import { runWithDeliveryScope, type PendingDeliveryStore } from '../jobs/pending-delivery.js';
import type { MediaStore } from '../media/store.js';
import { mediaAccessForWorkspace, type MediaAccess } from '../media/access.js';
import {
  resolveChannelProductRefs,
  resolvedRefsToChannelProducts,
  type ChannelProducts,
  type PendingProductRef,
  type ResolvedChannelProductRef,
} from './channel-products.js';

export interface PendingProductBatch {
  ownerId: string;
  refs: PendingProductRef[];
}

export type PendingProductDeliver = (
  products: ChannelProducts,
) => void | { ok: boolean } | Promise<void | { ok: boolean }>;

export interface PendingProductSettlementOptions {
  pending: PendingDeliveryStore;
  workspaceKey: string;
  platform: string;
  media?: MediaStore;
  access?: MediaAccess;
  batches: PendingProductBatch[];
  deliver?: PendingProductDeliver;
}

export interface PendingProductSettlementFailure {
  ownerId: string;
  error: string;
}

export interface PendingProductSettlementResult {
  delivered: number;
  acked: string[];
  failed: PendingProductSettlementFailure[];
}

interface SettlementPlan {
  batch: PendingProductBatch;
  toSend: ResolvedChannelProductRef[];
  blocked: ResolvedChannelProductRef[];
  products: ChannelProducts;
}

type DeliveryOutcome = { ok: true } | { ok: false; error: string };

function emptyResult(): PendingProductSettlementResult {
  return { delivered: 0, acked: [], failed: [] };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '未知错误');
}

function blockedText(blocked: ResolvedChannelProductRef[]): string {
  return blocked.map((item) => {
    const fallback = item.status === 'denied'
      ? '无权读取媒体'
      : item.status === 'invalid'
        ? '媒体引用无效'
        : '媒体读取异常';
    return `${item.status}：${item.error || fallback}`;
  }).join('；');
}

function prepareBatch(
  options: PendingProductSettlementOptions,
  access: MediaAccess,
  batch: PendingProductBatch,
): SettlementPlan {
  const resolved = resolveChannelProductRefs(options.media, batch.refs, access);
  const blocked = resolved.filter((item) => item.status === 'denied' || item.status === 'invalid' || item.status === 'error');
  const toSend = resolved.filter((item) => item.status === 'ok'
    && !!item.b64
    && (!item.deliveryHash || !options.pending.isDeliveredRecently(item.deliveryHash, options.workspaceKey, options.platform)));
  return { batch, toSend, blocked, products: resolvedRefsToChannelProducts(toSend) };
}

function recordFailure(
  options: PendingProductSettlementOptions,
  batch: PendingProductBatch,
  error: string,
  result: PendingProductSettlementResult,
): void {
  const message = error || '产物未发送';
  options.pending.fail(options.workspaceKey, options.platform, batch.ownerId, message);
  result.failed.push({ ownerId: batch.ownerId, error: message });
}

function settleBatch(
  options: PendingProductSettlementOptions,
  plan: SettlementPlan,
  outcome: DeliveryOutcome,
  result: PendingProductSettlementResult,
): void {
  const blocked = blockedText(plan.blocked);
  if (!outcome.ok) {
    recordFailure(options, plan.batch, [outcome.error, blocked].filter(Boolean).join('；'), result);
    return;
  }
  try {
    for (const item of plan.toSend) {
      if (item.deliveryHash) options.pending.markDelivered(item.deliveryHash, options.workspaceKey, options.platform);
    }
    result.delivered += plan.toSend.length;
    if (plan.blocked.length) {
      recordFailure(options, plan.batch, blocked, result);
    } else {
      options.pending.ack(options.workspaceKey, options.platform, [plan.batch.ownerId]);
      result.acked.push(plan.batch.ownerId);
    }
  } catch (error) {
    recordFailure(options, plan.batch, `产物送达状态落盘失败：${errorText(error)}`, result);
  }
}

async function deliverBatch(
  options: PendingProductSettlementOptions,
  plan: SettlementPlan,
): Promise<DeliveryOutcome> {
  const deliver = options.deliver;
  // 旧上下文缺省也先真实调用发送原语；反解失败仍在 settleBatch 留队，空调用不等于送达。
  const invokeWithoutLegacyContext = !!deliver && !options.media && !options.access;
  if (!plan.toSend.length && !invokeWithoutLegacyContext) return { ok: true };
  if (!deliver) return { ok: false, error: '没有可用的产物发送原语' };
  return runWithDeliveryScope(options.workspaceKey, options.platform, async (): Promise<DeliveryOutcome> => {
    try {
      const result = await deliver(plan.products);
      if (result && result.ok === false) return { ok: false, error: '平台未确认产物全部送达' };
      return { ok: true };
    } catch (error) {
      return { ok: false, error: `平台产物发送异常：${errorText(error)}` };
    }
  });
}

function legacySettlementWithoutContext(options: PendingProductSettlementOptions): PendingProductSettlementResult | null {
  if (options.media || options.access || options.deliver) return null;
  const result = emptyResult();
  for (const batch of options.batches) {
    try {
      options.pending.ack(options.workspaceKey, options.platform, [batch.ownerId]);
      result.acked.push(batch.ownerId);
    } catch (error) {
      recordFailure(options, batch, errorText(error), result);
    }
  }
  return result;
}

/**
 * 公共 drain 与企微补发尾段共用的真实结算路径。
 * 每个队列 item 独立发送、独立 ack/fail；同一 item 里的 denied 不会拦死其它 item，
 * 但会拦住自己，已经成功的正常引用则由本工作区、本平台的 delivered 哈希保证重试不再发送。
 * 没有媒体、身份上下文和 deliver 的旧收集器只保留出队清理契约，不计 delivered、不写送达哈希。
 */
export async function settlePendingProductBatches(
  options: PendingProductSettlementOptions,
): Promise<PendingProductSettlementResult> {
  const legacy = legacySettlementWithoutContext(options);
  if (legacy) return legacy;
  const result = emptyResult();
  const access = options.access ?? mediaAccessForWorkspace(options.media, options.workspaceKey);
  for (const batch of options.batches) {
    let plan: SettlementPlan;
    try {
      plan = prepareBatch(options, access, batch);
    } catch (error) {
      recordFailure(options, batch, `产物反解异常：${errorText(error)}`, result);
      continue;
    }
    const outcome = await deliverBatch(options, plan);
    settleBatch(options, plan, outcome, result);
  }
  return result;
}

/**
 * 旧版企微句柄的同步兼容入口：调用方明确说“这批已经发完”时，仍走同一套逐引用结算，
 * 因而 denied/invalid/read-error 不会被这个旧入口重新变成成功。
 */
export function ackPendingProductBatches(
  options: PendingProductSettlementOptions,
): PendingProductSettlementResult {
  const legacy = legacySettlementWithoutContext(options);
  if (legacy) return legacy;
  const result = emptyResult();
  const access = options.access ?? mediaAccessForWorkspace(options.media, options.workspaceKey);
  for (const batch of options.batches) {
    try {
      const plan = prepareBatch(options, access, batch);
      settleBatch(options, plan, { ok: true }, result);
    } catch (error) {
      recordFailure(options, batch, `产物反解异常：${errorText(error)}`, result);
    }
  }
  return result;
}
