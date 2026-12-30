/**
 * 模型密钥健康巡检（T71·2026-09-03《升级优化开发方案》P0）：
 * 用户真机痛点——模型密钥失效（如两个 DeepSeek 账号 401）没人知道，直到某次对话失败才暴露。
 * 每 6 小时（启动后 90 秒首巡）逐个检查带 API Key 的服务商能否读取模型列表。
 * 401/403 表示该接口拒绝访问，不能证明密钥失效。有效的列表响应解除告警。
 */
import { createLogger } from '../core/logger.js';
import { embeddingApi, validVector } from '../knowledge/embedding-api.js';
import { smartFetch } from '../core/proxy.js';
import { outboundPolicyFor, type OutboundPolicy } from '../core/outbound.js';
import type { ModelStore } from './store.js';
import { probeModelList } from './model-list.js';
import * as alerts from '../core/alerts.js';
import { activeVault } from '../core/vault.js'; // ★T108：巡检先自检「保险库可解」（主钥坏了会让全部通道被静默跳过）
import { resolveKbEmbedding } from '../knowledge/embedding-source.js'; // T143：嵌入模型探活（只读引用，不改它）
import { setKeyHealth, keyHealthStatus, healthBaseURL, type KeyHealth } from './health-state.js'; // 最近一轮结果存在不带依赖的小文件里（读的一方不必拖进巡检）

export { keyHealthStatus, type KeyHealth };

const log = createLogger('model-health');

const prevFailKey = new Map<string, string>(); // 去重：同一错误只报第一次

/** 列表权限与实际模型调用权限可能不同。网络或服务问题不建议换密钥。 */
export function healthFailHint(keyInvalid: boolean): string {
  return keyInvalid
    ? '可能是没有列表权限或密钥失效。仅凭列表结果无法判断模型调用是否可用。请先核对权限，确认密钥失效后再到「模型」面板把 API Key 重新填好。'
    : '网络中断、超时或服务端错误通常不是密钥问题。请核对接入地址和列表格式，使用代理或 VPN 时检查分流设置。';
}

type RoleResolver = (username: string) => string | undefined;

/** 发送中的一轮只记失效 ID，避免编辑、删除后被尚未完成的旧轮次写回。 */
const inFlight = new Map<ModelStore, { invalidated: Set<string>; task: Promise<KeyHealth[]> }>();

export function forgetProviderHealth(username: string, providerId: string): void {
  const key = `${username}/${providerId}`;
  for (const { invalidated } of inFlight.values()) invalidated.add(key);
  prevFailKey.delete(key);
  alerts.clear(providerId === 'embedding' ? `embed:${username}` : `key:${key}`);
  setKeyHealth(keyHealthStatus().filter(item => item.username !== username || item.providerId !== providerId));
}

function displayName(name: string, apiKey?: string, address?: string): string {
  if (typeof name !== 'string' || !name.trim()) return '自定义';
  if (address) {
    try {
      const host = new URL(address).hostname;
      if (host && name.toLowerCase().includes(host)) return '自定义';
    } catch { return '自定义'; }
  }
  return /:\/\/|[?#@\r\n]/.test(name) || (apiKey && name.includes(apiKey)) ? '自定义' : name;
}

export async function patrolKeys(
  store: ModelStore, roleFor: RoleResolver = () => undefined, fetcher: typeof smartFetch = smartFetch,
): Promise<KeyHealth[]> {
  // 定时任务与手动刷新可能同时触发。一次只向每个通道发一份巡检，避免过时的回复覆盖本轮结论。
  const current = inFlight.get(store);
  if (current) {
    if (!current.invalidated.size) return current.task;
    // 当前轮次已用过旧配置，等待它结束。仅在收到显式刷新请求时，才基于新配置再查。
    await current.task;
    return patrolKeys(store, roleFor, fetcher);
  }
  const invalidated = new Set<string>();
  const task = Promise.resolve().then(() => collectHealth(store, roleFor, fetcher, invalidated))
    .finally(() => { inFlight.delete(store); });
  inFlight.set(store, { invalidated, task });
  return task;
}

async function collectHealth(
  store: ModelStore, roleFor: RoleResolver, fetcher: typeof smartFetch, invalidated: Set<string>,
): Promise<KeyHealth[]> {
  const usernames = new Set<string>(store.usernames());

  const results: KeyHealth[] = [];
  // ★T108「保险库可解」自检：主钥坏了 / 被换了，models.json 里的 Key 一把都解不开——
  //   而 getApiKey 解不开只是静默 return undefined、下面这轮会把每条通道都 `continue` 跳过，
  //   于是「看着一切正常，其实全瘫」。先自检、先亮出来。
  const v = activeVault();
  if (v) {
    const st = v.selfTest();
    results.push({
      username: '-', providerId: '__vault__', name: '保险库可解', baseURL: '',
      ok: st.ok, keyInvalid: false, ...(st.error ? { error: st.error } : {}), at: Date.now(),
    });
    if (!st.ok) {
      alerts.raise('vault:self-test', 'error',
        `⚠️ 密钥保险库解不开了（${st.error ?? '主密钥不匹配'}）——已配置的模型密钥 / 渠道密钥这一轮都取不出来；` +
        '若 .vault-key 被换过，把原件或 .vault-key.bak 放回数据根后重启即可恢复。',
        { fp: st.error ?? 'probe' });
    } else {
      alerts.clear('vault:self-test');
    }
  }
  for (const username of usernames) {
    let providers: ReturnType<ModelStore['listProviders']>;
    try { providers = store.listProviders(username); } catch { continue; }
    for (const p of providers) {
      if (!p.hasKey) continue; // 无 Key（本地 Ollama 等）无从「密钥失效」
      const key = `${username}/${p.id}`;
      if (invalidated.has(key)) continue;
      // 前一家返回前，下一家可能已经换地址、换密钥或被删除。只用同一份自有配置发请求。
      const connection = store.resolvePatrolConnection(username, p);
      if (!connection) continue;
      const { apiKey } = connection;
      const policy = outboundPolicyFor(roleFor(username));
      const resp = await probeModelList(connection, policy, fetcher);
      if (invalidated.has(key) || store.resolvePatrolConnection(username, p)?.apiKey !== apiKey) continue;
      const item: KeyHealth = {
        username, providerId: p.id, name: displayName(p.name, apiKey, p.baseURL), baseURL: healthBaseURL(p.baseURL, apiKey),
        ok: resp.ok, keyInvalid: !resp.ok && (resp.status === 401 || resp.status === 403),
        ...(!resp.ok ? { error: resp.status ? `HTTP ${resp.status}` : resp.error } : {}),
        at: Date.now(),
      };
      results.push(item);
      const failKey = item.ok ? '' : item.error ?? '连接异常';
      const prev = prevFailKey.get(key);
      if (!item.ok && failKey !== prev) log.warn(`模型列表巡检：${failKey.replace(/。$/, '')}。${healthFailHint(item.keyInvalid)}`);
      if (item.ok && prev) log.info('模型列表访问恢复');
      // 401/403 进告警总线，同一问题按原指纹去重。只有读取到列表才算恢复。
      //   连接异常属瞬时（网络抖动），照旧只记日志不打扰人。
      if (item.keyInvalid) {
        alerts.raise(`key:${key}`, 'error',
          `⚠️ 「${item.name}」的模型列表访问被拒（${item.error}）。${healthFailHint(true)}`,
          { to: username, fp: item.error, meta: { username, providerId: p.id, name: item.name } });
      } else if (item.ok) {
        alerts.clear(`key:${username}/${p.id}`);
      }
      if (failKey) prevFailKey.set(key, failKey); else prevFailKey.delete(key);
    }
    // ★T143 嵌入模型探活：用户在「模型·向量」指了云端嵌入模型，但那个模型名在服务商侧不存在时，
    //   知识库检索会一路**静默**退回关键词匹配（语义召回层在失效期缺席）——还能用，但口径悄悄降了一档，
    //   用户不知道。这里如实告诉他（★X-19 更正：原先文案声称会回落到本机内置向量，与实现不符——实际顶班的是关键词匹配）。
    //   T117：探针结果也进 results（providerId='embedding'）——keyHealthStatus()/周报同样看得见「向量这条通道好不好」。
    if (invalidated.has(`${username}/embedding`)) continue;
    const embItem = await probeEmbedding(store, username, outboundPolicyFor(roleFor(username)), fetcher);
    if (embItem) results.push(embItem);
  }
  const current = invalidated.size ? results.filter(item => !invalidated.has(`${item.username}/${item.providerId}`)) : results;
  setKeyHealth(current);
  return current;
}

/**
 * 嵌入模型探活（T143）：选了云端嵌入模型就真发一次 /embeddings 试试。
 * 用不了 → 告警一句实话（★X-19）：失效期知识库检索由**关键词匹配**顶班（语义召回缺席），换个模型名即可恢复；
 * 用得了/本来就用本机 → clear。网络抖动不告警（下一轮 6 小时后再看）。
 * T117：结果同时以一条 KeyHealth（providerId='embedding'）回给巡检——让 keyHealthStatus()/周报也看得见
 *   「向量这条通道好不好」；401/403 记 keyInvalid（访问被拒），404/400 等记 ok=false（模型名/请求问题）。
 *   用本机内置向量 / 网络抖动 → 回 null（不入表，免得把「本来就没这条通道」或一次抖动记成故障）。
 */
async function probeEmbedding(store: ModelStore, username: string, policy: OutboundPolicy, fetcher: typeof smartFetch): Promise<KeyHealth | null> {
  const key = `embed:${username}`;
  let e: ReturnType<typeof resolveKbEmbedding>;
  try { e = resolveKbEmbedding(store, username); } catch { return null; }
  if (!e.remote) { alerts.clear(key); return null; } // 用内置本地向量，无从失效
  const remote = e.remote;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const api = embeddingApi(remote);
      const resp = await fetcher(api.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(remote.apiKey ? { Authorization: `Bearer ${remote.apiKey}` } : {}) },
        body: api.body(['ok']),
        signal: ctrl.signal,
      }, policy);
      const body = resp.ok ? await resp.text() : '';
      if (!resp.ok) {
        try { await resp.body?.cancel(); } catch { /* 取消失败不覆盖 HTTP 状态 */ }
      }
      const current = resolveKbEmbedding(store, username).remote;
      if (!current) { alerts.clear(key); return null; }
      if (current.model !== remote.model || current.baseURL !== remote.baseURL || current.apiKey !== remote.apiKey) return null;
      const model = displayName(remote.model, remote.apiKey);
      const base = { username, providerId: 'embedding', name: `向量模型 ${model}`,
        embeddingModel: model, baseURL: healthBaseURL(remote.baseURL, remote.apiKey), at: Date.now() };
      if (resp.ok) {
        try {
          const items = api.items(JSON.parse(body)?.data);
          if (items.length === 1 && validVector(items[0]?.embedding)) {
            alerts.clear(key);
            return { ...base, ok: true, keyInvalid: false };
          }
        } catch { /* 服务商也可能用 200 返回错误页。 */ }
        const error = '接口已连接，但未返回有效向量。请检查向量型号和调用权限。';
        alerts.raise(key, 'warn', error, { to: username, fp: 'empty-embedding', meta: { username, model } });
        return { ...base, ok: false, keyInvalid: false, error };
      }
      alerts.raise(key, 'warn',
        `⚠️ 你在「模型·向量」选的嵌入模型本次请求失败（HTTP ${resp.status}）。失效期间知识库检索由关键词匹配顶班（语义召回暂时缺席）。请核对模型名和调用权限。`,
        { to: username, fp: `HTTP ${resp.status}`, meta: { username, model } });
      return { ...base, ok: false, keyInvalid: resp.status === 401 || resp.status === 403, error: `HTTP ${resp.status}` };
    } finally { clearTimeout(timer); }
  } catch {
    return null; /* 网络抖动不告警、也不入表（下一轮 6 小时后再看） */
  }
}

let timer: NodeJS.Timeout | null = null;

/** 启动巡检：90 秒后首巡，此后每 6 小时一轮。重复调用不叠定时器。 */
export function startKeyHealthPatrol(store: ModelStore, roleFor: RoleResolver = () => undefined): void {
  if (timer) return;
  const run = (): void => { void patrolKeys(store, roleFor).catch(() => log.warn('模型巡检未完成，请检查配置和保险库')); };
  timer = setInterval(run, 6 * 3600_000);
  timer.unref();
  setTimeout(run, 90_000).unref();
}
