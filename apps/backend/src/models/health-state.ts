/**
 * 模型密钥巡检的「最近一轮结果」（2026-09-25 从 models/health.ts 拆出）：巡检（health.ts）写，面板 / 周报 / 媒体试运行回执读。
 * 单独成一个不带依赖的小文件——读结果的一方（chat/mediaresolve 给媒体连接带上巡检结论）不必把巡检本身的依赖一起拖进来。
 */
export interface KeyHealth {
  username: string;
  providerId: string;
  name: string;
  baseURL: string;
  ok: boolean;
  /** 兼容字段。401/403 表示被测接口拒绝访问，不能据此断定密钥失效或模型不可调用。 */
  keyInvalid: boolean;
  /** 向量探活对应的型号。兼容只带地址的旧内存快照。 */
  embeddingModel?: string;
  error?: string;
  at: number;
}

let lastResults: KeyHealth[] = [];

/** 巡检一轮跑完后整份替换。编辑或删除连接时移除该配置的旧结果。 */
export function setKeyHealth(results: KeyHealth[]): void {
  lastResults = results;
}

/** 最近一轮巡检结果（前端/周报用）。 */
export function keyHealthStatus(): KeyHealth[] {
  return lastResults;
}

export function healthBaseURL(raw: string, apiKey?: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    const value = url.origin + (url.pathname === '/' ? '' : url.pathname);
    return apiKey && value.includes(apiKey) ? '' : value;
  } catch { return ''; }
}
