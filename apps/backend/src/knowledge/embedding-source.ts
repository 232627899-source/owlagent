import type { ModelStore } from '../models/store.js';
import { LOCAL_EMBEDDING, type KbEmbedding } from './embedder.js';

/**
 * 知识库嵌入源解析（用户 2026-07-03「向量模型不能从本地模型和各种配置好的云模型切换」）：
 * 把「模型面板·向量分页」里的选择翻译成向量索引能直接用的嵌入源描述。
 *
 * 规则（诚实优先，一切拿不准都回内置本地——检索链路绝不因配置问题断掉）：
 *   · 未指派 embedding 用途 → 内置本地 bge-small-zh（缺省，与从前完全一致）；
 *   · 指派的服务商已被删（resolveRole 悬空自动清）→ 回内置本地，旧向量下次用到时自动重建回本地空间；
 *   · 只认 **openai-compatible** 服务商（标准 POST /embeddings 口）——Anthropic 类通道
 *     没有嵌入接口、Ollama 的 /v1/embeddings 覆盖面没保证，诚实不接，绝不假装能用；
 *   · sig ＝ 'remote:<baseURL>#<model>'，**绝不含密钥**（要落盘进向量文件）。
 */
export function resolveKbEmbedding(store: ModelStore, workspaceKey: string): KbEmbedding {
  const r = store.resolveRole(workspaceKey, 'embedding');
  if (!r || r.type !== 'openai-compatible' || !r.baseURL || !r.model) return LOCAL_EMBEDDING;
  const base = r.baseURL.replace(/\/+$/, '');
  return { sig: `remote:${base}#${r.model}`, remote: { baseURL: base, apiKey: r.apiKey, model: r.model } };
}
