// 供应商返回的型号、用途和命名规则由管理页和后端共用。
import {
  ZERO_TOKEN_BASE_URL, zeroTokenModelGroup, type ZeroTokenScope,
} from '../../../backend/src/models/zero-token-catalog.js';
import { importChoice } from '../utils/modelImport';
import type { UsageRole } from '../utils/modelkinds';
export * from '../../../backend/src/models/zero-token-catalog.js';

// Only the registration link carries the referral. Model requests use ZERO_TOKEN_BASE_URL.
export const ZERO_TOKEN_REGISTER_URL = 'https://zzq.si/register?aff=A9JTN6229HCG';
export const ZERO_TOKEN_DOCS_URL = 'https://zzq.si/docs';

export function zeroTokenPreferredChat(discovered: string[]): string | undefined {
  return zeroTokenPreferredRole(discovered, 'chat');
}

export function zeroTokenPreferredRole(discovered: string[], role: UsageRole, requested?: string): string | undefined {
  return importChoice({ type: 'openai-compatible', baseURL: ZERO_TOKEN_BASE_URL, models: discovered }, role, requested);
}

export const ZERO_TOKEN_GROUP_DEFAULTS: Record<ZeroTokenScope, Partial<Record<UsageRole, string>>> = {
  claude: { chat: 'claude-opus-5-6', coding: 'claude-opus-5-6' },
  openai: { chat: 'gpt-6.3-astra', coding: 'gpt-6.3-astra', image: 'gpt-image-2.6-sunburst' },
  cn: {
    chat: 'deepseek-v4-pro', coding: 'deepseek-v4-pro', image: 'seedream-image-v5.0-pro',
    video: 'kling-video-v4', threed: 'hy-3d-3.1', voice: 'minimax-speech-2.8-hd',
    asr: 'wand-asr-v1', music: 'minimax-music-v3.0',
  },
  google: {}, grok: {}, auto: {}, other: {}, all: {},
};

/** 选择器只展示当前密钥返回的分组。名称不决定实际权限，未知 ID 仍允许导入。 */
export function zeroTokenScopes(models: string[]): ZeroTokenScope[] {
  const groups = [...new Set(models.map(zeroTokenModelGroup))];
  return groups.length > 1 ? ['all', ...groups] : groups;
}

/** 只从已返回、已选择且引擎可调用的型号生成首次配置。向量用途需要用户单独确认。 */
export function zeroTokenDefaults(models: string[], group: ZeroTokenScope): Partial<Record<UsageRole, string>> {
  const defaults: Partial<Record<UsageRole, string>> = {};
  const preset = ZERO_TOKEN_GROUP_DEFAULTS[group];
  for (const role of ['chat', 'coding', 'image', 'video', 'threed', 'voice', 'asr', 'music'] as const) {
    const model = zeroTokenPreferredRole(models, role, preset[role]);
    if (model) defaults[role] = model;
  }
  return defaults;
}
