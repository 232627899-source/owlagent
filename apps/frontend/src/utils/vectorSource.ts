import { ui as uiText } from '../i18n/ui.js';
/**
 * 知识库「智能检索（按意思找）」当前用哪套向量模型的一句人话（用户 2026-07-08·#576）。
 *
 * 背景：向量嵌入源可在「模型 · 搜索 · 向量大模型」里显式切换——不指派＝内置本地 bge-small-zh、
 *   指派了云端向量模型（如火山方舟 doubao-embedding-vision）＝知识库检索走云端（后端 resolveKbEmbedding→
 *   embFor→search 早已按这把开关走·向量可切换二端到端锁已证）。/vector/status 会如实回 embedding
 *   （mode: local/remote + model + stale/rebuilding/failed）。
 *
 * 从前知识库面板这句说明写死「本地中文模型已随包内置、纯本机、零额度」，从不读 embedding——
 *   于是即便用户已选云端、正走云端，面板仍显示成本地，把「已在生效的云端选择」藏起来了。
 *   本纯函数把这句人话收口成一处（同一逻辑只留一处·可直测）：选云端就点名云端模型、绝不谎称纯本机；
 *   云端算不出/换源重建中也如实说。知识库面板 vecSubtext 直接调它。
 */
export interface VecEmbeddingInfo {
  mode: 'local' | 'remote';
  model: string;
  /** 旧向量与当前所选模型不一致、待用块原文重建。 */
  stale?: boolean;
  /** 正在用块原文重建向量。 */
  rebuilding?: boolean;
  /** 上次重建没成、这一刻走关键词回退（等自动重试）——云端配错/不通时如实分流的依据。 */
  failed?: boolean;
  /** 云端建索引失败的真实原因（云端原话：限流/额度/模型不对等；绝不含密钥）——如实点破，别让用户猜。 */
  failedReason?: string;
}

/** 只取本函数用得到的字段（与 api/knowledge.ts VectorStatus 同形，避免耦合整份类型）。 */
export interface VecStatusLike {
  enabled: boolean;
  chunks: number;
  building: boolean;
  /** 整库建索引进度「已处理 done / 共 total 条」——正在整库建索引时有值，让面板显示分母（慢速云端建索引也看得见推进）。 */
  buildProgress?: { done: number; total: number };
  model: { status: 'idle' | 'loading' | 'ready' | 'error'; error: string };
  embedding?: VecEmbeddingInfo;
}

const SWITCH_HINT = '「模型 · 搜索 · 向量大模型」';

/**
 * 知识库「智能检索」开关下那句说明——如实跟着**当前生效的向量源**走（本地/云端），别再一律显示本地。
 *   · 未开启：说清「开启后会用哪个」——云端就点名云端模型、本地就说默认内置本地（都指路可在哪里切换）；
 *   · 已开启：说清「正用哪个」；云端算不出＝已回退关键词、稍后重试；换源重建中＝正在重建、期间走关键词。
 */
export function vectorSubtext(v: VecStatusLike): string {
  const emb = v.embedding;
  const remote = emb?.mode === 'remote';
  const cloud = remote ? emb?.model || uiText('云端向量模型') : '';
  const chunks = (v.chunks || 0).toLocaleString();
  // 建索引进度后缀：正在整库建索引且拿到分母＝显示「已处理 X / 共 Y 条」（顺带已建块数），让慢速云端建索引也看得见推进、不疑心卡死；
  //   拿不到分母（单条增量重建、或刚起步还没登记）就退回原来的「已建 N 块」。承 #578——退避重试骑限流后建索引更慢，进度可见更要紧。
  const prog = v.buildProgress;
  const buildTail =
    prog && prog.total > 0
      ? uiText('（已处理 {0} / 共 {1} 条{2}）', [prog.done.toLocaleString(), prog.total.toLocaleString(), v.chunks ? ` · 已建 ${chunks} 块` : ''])
      : v.chunks
        ? (' ' + uiText('已建 {0} 块', [chunks]))
        : '';

  if (v.enabled) {
    // 云端算不出向量（配错/该地址无 /embeddings/被限流等）：如实说已回退关键词，绝不假装在用云端。带上云端真实原因（有则点破，别让用户猜）。
    if (remote && emb?.failed) {
      const why = emb?.failedReason ? uiText('（云端返回：{0}）', [emb.failedReason]) : '';
      return uiText('已开启 · 云端向量模型「{0}」暂时算不出向量{1}，已自动回退关键词检索（不影响使用，稍后自动重试）', [cloud, why]);
    }
    // 刚切了源、正用块原文重建（本地↔云端维度不同、不可混用，必须重建）：如实说，期间走关键词。
    if (remote && (emb?.rebuilding || emb?.stale))
      return uiText('正在切换到云端向量模型「{0}」并重建语义索引…（这期间先用关键词检索，功能不受影响）', [cloud]);
    if (v.building)
      return remote
        ? uiText('正在用云端向量模型「{0}」建立语义索引…{1}', [cloud, buildTail])
        : v.model.status === 'loading'
          ? uiText('本地模型加载中…（随包内置、无需下载）')
          : uiText('正在建立语义索引…{0}', [buildTail]);
    if (!remote && v.model.status === 'error') return uiText('本地向量模型出错，已自动回退关键词检索');
    return remote
      ? uiText('已开启 · 正用云端向量模型「{0}」· 已建 {1} 块语义向量', [cloud, chunks])
      : uiText('已开启 · 正用内置本地中文向量模型 · 已建 {0} 块语义向量', [chunks]);
  }
  // 未开启：如实说明开启后会用哪个——跟着模型页向量大模型的选择走（云端点名·本地说默认内置）。
  return remote
    ? uiText('开启后按"意思"找资料、更准。将使用你在{0}选定的云端向量模型「{1}」', [SWITCH_HINT, cloud])
    : uiText('开启后按"意思"找资料、更准（默认用内置本地中文模型：开箱即用、纯本机、零额度；可在{0}切换到云端向量模型）', [SWITCH_HINT]);
}
