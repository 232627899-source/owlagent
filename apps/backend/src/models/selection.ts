import { createHash } from 'node:crypto';
import type { AuthInfo } from '../auth/service.js';
import type { ModelsConfig } from './types.js';
import type { resolveChatDefault } from './model-kinds.js';

// 仅比较服务端已解析的配置。客户端不能指定地址、密钥或越过角色权限选模型。
// 共享服务商换地址、换账号或撤回授权时，型号和服务商 ID 都可能没变。
export function routingRevision(workspace: string, cfg: ModelsConfig): string {
  return createHash('sha256').update(JSON.stringify([
    workspace, cfg.defaultProvider, cfg.defaultModel, cfg.chatReasoning, cfg.roles, cfg.expert,
    // 仅改显示名不影响正在编辑的消息。上下文上限、输出限制和通道配置均参与核对。
    cfg.providers.map(({ name: _name, userNamed: _custom, ...route }) => route),
  ])).digest('hex');
}

export type ModelExpectation = {
  workspace: string;
  providerId: string;
  model: string;
  routing?: string;
};

export function selectionConflict(
  expected: ModelExpectation | null | undefined, workspace: string,
  head: ReturnType<typeof resolveChatDefault>, routing: string, canPick = true,
) {
  if (expected === undefined) return;
  if (expected?.workspace !== workspace) return 'MODEL_SCOPE_CHANGED';
  // 仅可对话的账号同样校验工作区和分配版本，客户端不需要知道具体服务商或型号。
  if (!canPick) {
    if (expected.model !== '' || expected.providerId !== '' || expected.routing !== routing) return 'MODEL_CHANGED';
    return;
  }
  if (expected.providerId !== (head?.provider.id ?? '') || expected.model !== (head?.model ?? '') ||
      (expected.routing !== undefined && expected.routing !== routing)) return 'MODEL_CHANGED';
}

export function canViewReplyModel(auth: AuthInfo | null): boolean {
  return auth?.role === 'admin' || !!auth?.permissions?.models;
}

export interface ReplyModel {
  provider: string;
  model: string;
  fallback?: boolean;
}

// 只接受引擎实际记录的顺序和型号，不能用同名型号反查账号，也不能用当前选择补全。
export function replyModelFor(
  choices?: (ReplyModel | undefined)[],
  answer?: { model: string; hop: number },
): ReplyModel | undefined {
  const choice = answer && choices?.[answer.hop];
  if (!answer || !choice || choice.model !== answer.model) return;
  return { provider: choice.provider, model: choice.model, ...(answer.hop > 0 && { fallback: true }) };
}
