/**
 * RWR-S01 · 统一资源所有权检查（用户 2026-08-15《插件页面优化》文档）。
 *
 * 铁律：
 *  · **先验权、后动作**——任何读取 / 停止 / 删除 / 下载 / 导入，在触达资源（杀进程、读文件、删记录）之前
 *    必须先过本闸；拒绝一律发生在副作用之前。
 *  · **统一拒绝、不泄漏存在性**——「资源不存在」与「不是你的」对外返回**同一个** Denial（404 / 同一句文案），
 *    调用方无法据此探测别人的资源 id 是否存在。
 *  · **审计不含内容**——拒绝审计只记：动作、资源类型、资源 id、主体标识摘要（sha1 前 8 位，不记用户名明文）、
 *    原因（not-found / not-owner）、可选 requestId；绝不记资源内容。
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../core/logger.js';

const log = createLogger('resource-owner');

export type OwnerAction = 'read' | 'stop' | 'delete' | 'download' | 'import' | 'subscribe';

/** 统一拒绝（不区分「不存在」与「不是你的」——对外一字不差）。 */
export interface OwnerDenial {
  ok: false;
  status: 404;
  error: string;
}
export interface OwnerOk<T> {
  ok: true;
  resource?: T;
}
export type OwnerResult<T = unknown> = OwnerOk<T> | OwnerDenial;

/** 主体标识摘要：审计里不出现用户名明文（sha1 前 8 位足够关联排查）。 */
export function subjectDigest(subject: string): string {
  return createHash('sha1').update(String(subject || '')).digest('hex').slice(0, 8);
}

export const UNIFORM_DENIAL: OwnerDenial = Object.freeze({ ok: false, status: 404, error: '资源不存在' });

export interface RequireInput<T> {
  /** 发起主体（用户名 / 工作区键）。 */
  subject: string;
  action: OwnerAction;
  resourceType: string;
  resourceId: string;
  /** 资源属主（资源不存在时给 undefined——与 not-owner 同罪同罚、同文案）。 */
  owner?: string;
  /** 已按属主解析好的资源句柄（可选，验过就原样带回，路由只传句柄给执行器）。 */
  resource?: T;
  /** 请求关联 id（可观测性：按 requestId / runId 串联）。 */
  requestId?: string;
}

export class ResourceOwner {
  /**
   * 验权入口：通过 → { ok:true, resource }（resource 原样带回）；不通过 → 统一 Denial（404）。
   * 拒绝时记一条去敏审计（动作/类型/id/主体摘要/原因/reqId），通过时不刷屏（正常流不是审计对象）。
   */
  require<T = unknown>(input: RequireInput<T>): OwnerResult<T> {
    const { subject, action, resourceType, resourceId, owner, resource, requestId } = input;
    if (!subject || !resourceId) return UNIFORM_DENIAL;
    if (owner === undefined || owner === null || owner !== subject) {
      log.info(
        `deny action=${action} type=${resourceType} id=${String(resourceId).slice(0, 64)} ` +
          `subject=${subjectDigest(subject)} reason=${owner === undefined || owner === null ? 'not-found' : 'not-owner'}` +
          (requestId ? ` requestId=${String(requestId).slice(0, 64)}` : ''),
      );
      return UNIFORM_DENIAL;
    }
    return { ok: true, resource };
  }
}

/** 全局共享实例（无状态，纯函数式使用）。 */
export const resourceOwner = new ResourceOwner();
