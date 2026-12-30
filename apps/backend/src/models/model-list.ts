import type { ProviderType } from './store.js';
import type { OutboundPolicy } from '../core/outbound.js';
import { smartFetch } from '../core/proxy.js';
import { validModelId } from './inventory.js';
import { isZeroTokenBase } from './zero-token-catalog.js';

/**
 * 归一「接入地址」：削首尾空白与末尾斜杠，再削掉用户可能整段贴进来的端点后缀
 * （生图 /images/generations、改图 /images/edits、对话 /chat/completions、语音 /audio/speech、向量 /embeddings；
 * 灵刻统一媒体端点 /media/generate、/media/status——视频/音乐/语音都从这两个端点异步出片；
 * 火山方舟视频 /contents/generations/tasks——建任务端点），
 * 统一回基地址（如 .../v1）。这样不论用户填基地址、还是照服务商 API 文档把完整端点整段粘进来，
 * 测连通(/models) 与后续实际调用都能拼出正确地址。
 * 用户真机踩坑：自配生图模型把完整端点 .../v1/images/generations 填进接入地址，
 * 被下游拼成 .../v1/images/generations/images/generations，出图与测连通全失败；
 * 他自述「每次都填完整地址」，故视频火山方舟 /contents/generations/tasks 同类后缀一并削（否则拼两遍建任务 404）。
 */
export function normalizeBaseURL(baseURL: string): string {
  return baseURL
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/(images\/generations|images\/edits|chat\/completions|audio\/speech|embeddings|responses|messages|models|media\/generate|media\/status|contents\/generations\/tasks)$/i, '');
}

/** Ollama 发现模型使用原生路径，聊天走兼容路径。两者共享用户自定义的代理前缀。 */
export function providerBaseURL(type: ProviderType, input: string): string {
  const base = normalizeBaseURL(input);
  if (type !== 'ollama' || !base) return base;
  return base.replace(/\/(?:v1|api(?:\/(?:tags|chat))?)$/i, '') + '/v1';
}

type ListConnection = { protocol: ProviderType; baseURL: string; apiKey?: string };
type ListResult = { ok: true; models: string[] } | { ok: false; status?: number; error: string };

const badList = '服务返回的模型列表格式不正确，请核对接入地址和接口类型。';

/** 只转述已知的出站策略错误。网络库的异常可能含请求地址、凭据或响应片段。 */
function connectionError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === 'AbortError') return '连接超时';
    switch (e.message) {
      case '出于安全，不允许请求内网/本地地址':
      case 'HTTPS 出站不得降级为 HTTP':
      case '出站重定向次数过多':
      case '接入地址格式不正确':
      case '接入地址必须以 http:// 或 https:// 开头':
        return e.message;
    }
  }
  return '获取模型列表失败，请检查接入地址和网络。';
}

/** 手动测连通与定时巡检使用同一只读请求和出站策略。成功只表示能读取列表。 */
export async function probeModelList(
  { protocol, baseURL, apiKey }: ListConnection,
  policy: OutboundPolicy,
  fetcher: typeof smartFetch = smartFetch,
): Promise<ListResult> {
  if (typeof baseURL !== 'string' || !baseURL.trim()) return { ok: false, error: '接入地址格式不正确' };
  const base = providerBaseURL(protocol, baseURL);
  const url = protocol === 'ollama' ? base.slice(0, -3) + '/api/tags' : base + '/models';
  const headers: Record<string, string> = {};
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    // 海外服务商（OpenAI/Anthropic 等）走系统代理，国产/本地直连（血泪第 1、3、4 条）。
    const resp = await fetcher(url, { headers, signal: ctrl.signal }, policy);
    if (!resp.ok) {
      try { await resp.body?.cancel(); } catch { /* 取消失败不覆盖 HTTP 状态 */ }
      return { ok: false, status: resp.status, error: `接口返回 ${resp.status}` };
    }
    const data = (await resp.json()) as { data?: unknown; models?: unknown; error?: unknown } | null;
    const raw = protocol === 'ollama' ? data?.models : data?.data;
    if (data?.error || !Array.isArray(raw)) return { ok: false, error: badList };
    const clean = (value: unknown) => typeof value === 'string' ? value.trim() : '';
    // 零词元的展示名称与请求 ID 可能不同。保留命名空间、大小写和顺序，跳过明确不可用的记录。
    const zero = protocol !== 'ollama' && isZeroTokenBase(base);
    const rows = zero ? raw.filter(m => m?.available !== false && m?.enabled !== false &&
      !/^(?:disabled|unavailable|shutdown|offline)$/i.test(clean(m?.status))) : raw;
    const models = rows.map(m => protocol === 'ollama' ? clean(m?.name) || clean(m?.model) : clean(m?.id))
      .filter(id => zero ? validModelId(id) : !!id);
    // 允许空目录。非空列表却没有任何有效型号时，不用它解除上一次拒绝告警。
    if (rows.length && !models.length) return { ok: false, error: badList };
    return { ok: true, models: [...new Set(models)] };
  } catch (e) {
    return { ok: false, error: e instanceof SyntaxError ? badList : connectionError(e) };
  } finally {
    clearTimeout(timer);
  }
}
