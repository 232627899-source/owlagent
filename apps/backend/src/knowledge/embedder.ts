import { embeddingApi, validVector, type EmbeddingItem as Item } from './embedding-api.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Response } from 'undici';
import { createLogger } from '../core/logger.js';
import { smartFetch } from '../core/proxy.js';
import { prepareOnnxBackend } from './onnx-wasm.js';
import type { OutboundPolicy } from '../core/outbound.js';
// T117：云端嵌入源健康表（永久错的云端原话 + 冷却 + 自适应缩批）——状态与纯函数全在这一处。
import { noteFail, noteOk, cooledDown, healthOf, batchOf, noteBatchLimit, parseMaxBatch, EMBED_COOLDOWN_MS } from './embed-health.js';

/**
 * 本地中文嵌入（用户 2026-06-13·向量检索）：用 transformers.js 在**后端进程内**跑 bge-small-zh，
 * 把文本变成 512 维语义向量，供知识库做"按意思找"的向量检索（RAG 升级）。
 *
 * 关键取舍：
 *   - **后端进程内**做：引擎是每轮 per-request 子进程、放不了模型（每次加载太慢）；后端长驻、是知识库所在地。
 *   - **本地模型、零额度、数据不出本机**（合净室红线）；首次下载走**国内镜像 hf-mirror**（避开 huggingface.co 被墙）。
 *   - **懒加载**：进程启动不加载；首次真正用到（或用户"开启智能检索"）才下载/加载一次，整进程复用。
 */
const log = createLogger('embedder');

/** 向量模型报错的常见英文原话换成人话（原话照附在后面·2026-09-26 自检 F-19）；认不出的原样返回。 */
export function embedErrorCn(err: string, model?: string): string {
  const s = String(err || '');
  const m = model ? `「${model}」` : '';
  if (/does not exist|not[ _-]?found|no such model|do not have access|model_not_found/i.test(s)) {
    return `向量模型${m}在服务商账号里不存在或没开通——到「模型」页换一个，或去服务商那边开通（原话：${s}）`;
  }
  if (/unauthori[sz]ed|invalid[ _-]?api[ _-]?key|incorrect api key|\b40[13]\b/i.test(s)) return `向量模型${m}的密钥不对或没有权限（原话：${s}）`;
  return s;
}

const warnedAt = new Map<string, number>();
/** 同一句警告 10 分钟内只记一条（返回这次该不该记）；只压日志行数，失败照常记账、冷却照常生效。 */
export function shouldWarnOnce(msg: string, now = Date.now()): boolean {
  const last = warnedAt.get(msg);
  if (last !== undefined && now - last < 10 * 60_000) return false;
  if (warnedAt.size > 200) warnedAt.clear();
  warnedAt.set(msg, now);
  return true;
}

/**
 * bge-small-zh 的 ONNX 端口；512 维。改模型只动这两个常量。
 * ★导出（鲁棒一·开发文档第八章）：召回侧向量**统一用这本本地固定嵌入**，与用户所选对话大模型解耦——
 *   换对话模型召回结果不变。此常量被门禁钉死为 'Xenova/bge-small-zh-v1.5'，谁把召回改成依赖对话模型即红灯。
 */
export const EMBED_MODEL_ID = 'Xenova/bge-small-zh-v1.5';
export const EMBED_DIM = 512;
/**
 * 实际加载的本地模型（优化清单第 3 条·2026-09-21·换更强嵌入模型的量具口）：缺省就是上面随包内置那一个；
 * 只有显式设了环境变量 OWL_EMBED_MODEL_ID（模型 ID）/ OWL_EMBED_MODELS_DIR（模型实体所在目录）才换——
 * 用来在真实知识库题库上对比别的本地模型（scripts/kb-eval-real.mjs），产品缺省行为一个字不变。
 * 换了模型 sig 随之改变（local:<模型ID>），已有向量按「换源重建」那条既有路径重建。
 */
export const ACTIVE_EMBED_MODEL_ID = (process.env.OWL_EMBED_MODEL_ID || '').trim() || EMBED_MODEL_ID;

/**
 * **随包打包的模型目录**（用户 2026-06-13：不要首次下载、直接打进去）。
 * 锚程序自身位置：dev=src/knowledge、prod=dist/knowledge，向上两级都落到 apps/backend，
 * 故模型实体放 apps/backend/models/Xenova/bge-small-zh-v1.5/（config/onnx/tokenizer 一套）。
 */
const MODELS_DIR = (process.env.OWL_EMBED_MODELS_DIR || '').trim() || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'models');

export type EmbedderStatus = 'idle' | 'loading' | 'ready' | 'error';

interface FeatureOutput {
  data: Float32Array;
  dims: number[];
}
type Extractor = (texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<FeatureOutput>;

let extractor: Extractor | null = null;
let loadPromise: Promise<Extractor> | null = null;
let status: EmbedderStatus = 'idle';
let lastError = '';

/** 当前嵌入模型状态（供前端显示"未启用/下载中/就绪/出错"）。 */
export function embedderStatus(): { status: EmbedderStatus; error: string } {
  return { status, error: lastError };
}

/** 懒加载嵌入模型（随包内置 ~90MB，不需下载）。单例：整个进程只加载一次。 */
async function getExtractor(): Promise<Extractor> {
  if (extractor) return extractor;
  if (loadPromise) return loadPromise;
  status = 'loading';
  lastError = '';
  loadPromise = (async () => {
    const backend = prepareOnnxBackend();
    if (backend === 'wasm') log.info('这台机器没有原生推理库，向量模型改用 wasm 运行（结果相同，建索引会慢一些）');
    // 动态 import：不开启智能检索就完全不碰这个大依赖。
    const tf = (await import('@huggingface/transformers')) as unknown as {
      pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<Extractor>;
      env: { remoteHost: string; allowLocalModels: boolean; localModelPath: string; allowRemoteModels: boolean };
    };
    // **本地优先**：先在随包目录里找模型实体；找不到才回落国内镜像下载（极端情况兜底）。
    tf.env.localModelPath = MODELS_DIR;
    tf.env.allowLocalModels = true;
    tf.env.allowRemoteModels = true; // 万一打包缺文件，仍能走镜像补齐（正常路径用不到）
    tf.env.remoteHost = 'https://hf-mirror.com'; // 国内镜像，China 网络友好
    log.info(`加载本地中文嵌入模型 ${ACTIVE_EMBED_MODEL_ID}（随包内置，不需下载）：${MODELS_DIR}`);
    const t0 = Date.now();
    // dtype:'fp32' 对应随包的 onnx/model.onnx（v4 已弃用 quantized；fp32 是我们打进去的那份）。
    const ex = await tf.pipeline('feature-extraction', ACTIVE_EMBED_MODEL_ID, { dtype: 'fp32' });
    log.info(`嵌入模型就绪，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    extractor = ex;
    status = 'ready';
    return ex;
  })();
  loadPromise.catch((e) => {
    status = 'error';
    lastError = (e as Error).message || '加载失败';
    loadPromise = null; // 失败允许重试
    extractor = null;
    log.warn(`嵌入模型加载失败：${lastError}`);
  });
  return loadPromise;
}

/**
 * 一次喂给模型的最多块数（用户 2026-06-24·性能事故修复）：嵌入是 CPU 密集且同步占用主线程的计算，
 * 若把一份大文档的全部块（数千块）塞进**一次**前向运算，会瞬间撑起巨大张量 → 内存暴涨、整机卡死甚至
 * 进程 OOM 崩溃（实测 69 万字 ≈ 2000 块一次性嵌入，把后端顶到内存 99%、磁盘狂刷，约 4 分钟后崩溃重启、
 * 一块都没存上）。故改为**分小批**嵌入（每批 16 块），峰值内存有界；批与批之间让出事件循环，
 * 大文档建索引期间后端仍能正常响应其它请求。
 */
const EMBED_BATCH = 16;

/**
 * 本地嵌入的**接力口**（2026-09-22·两份模型合一）：bootstrap 把它指到知识库向量工作线程（KnowledgeVectorIndex.adoptLocalEmbedding），
 * 从此主线程上所有「内置本地嵌入」——记忆近义去重、技能签名与匹配、记忆语义召回回落、技能自动发现——都送到工作线程去算：
 * 主线程不再第二次加载同一个模型（裸量：加载即多占近 300 MB 常驻内存），ONNX 前向也不再同步占住后端主事件循环。
 * 没接（工作线程模块自身 / 单测 / 工作线程永久降级时的回落）＝原样进程内算，行为与从前一字不差（铁律 0）。
 */
type LocalEmbedVia = (texts: string[]) => Promise<Float32Array[]>;
let localEmbedVia: LocalEmbedVia | null = null;
export function setLocalEmbedVia(fn: LocalEmbedVia | null): void {
  localEmbedVia = fn;
}

/** 把若干文本嵌入成 512 维**归一化**向量（归一化后余弦相似度=点积）。空数组直接回空。接了接力口就送工作线程算，否则进程内算。 */
export async function embed(texts: string[]): Promise<Float32Array[]> {
  if (!texts.length) return [];
  return localEmbedVia ? localEmbedVia(texts) : embedInProcess(texts);
}

/** **进程内**真算（模型在本线程加载）：工作线程里跑的就是它；主线程只在工作线程不可用时回落到它。分小批跑，控内存、不卡死。 */
export async function embedInProcess(texts: string[]): Promise<Float32Array[]> {
  if (!texts.length) return [];
  // 记忆、知识库和技能会并发提交同一条本地查询。工作线程及其回退入口共用逻辑，
  // 只保留少量摘要和向量，不缓存明文、远端请求或失败结果。每个调用者拿到独立数组。
  if (texts.length !== 1 || texts[0].length > 8192) return runLocalBatch(texts);
  const key = createHash('sha256').update(texts[0], 'utf16le').digest('hex');
  const now = Date.now();
  let entry = localQueries.get(key);
  if (!entry || entry.expires <= now) {
    if (entry) localQueries.delete(key);
    if (localQueries.size >= 64) localQueries.delete(localQueries.keys().next().value!);
    const result = runLocalBatch(texts);
    entry = { result, expires: now + 15_000 };
    localQueries.set(key, entry);
    result.catch(() => {
      if (localQueries.get(key)?.result === result) localQueries.delete(key);
    });
  }
  const [vector] = await entry.result;
  return [vector.slice()];
}

const localQueries = new Map<string, { result: Promise<Float32Array[]>; expires: number }>();

async function runLocalBatch(texts: string[]): Promise<Float32Array[]> {
  const ex = await getExtractor();
  const vecs: Float32Array[] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH) {
    const batch = texts.slice(start, start + EMBED_BATCH);
    const out = await ex(batch, { pooling: 'mean', normalize: true });
    const dim = out.dims[out.dims.length - 1];
    for (let i = 0; i < batch.length; i++) {
      vecs.push(out.data.slice(i * dim, (i + 1) * dim));
    }
    // 让出事件循环：大文档建索引期间，后端仍能响应其它请求、整机不至卡死（同步前向运算被切成小段）。
    if (start + EMBED_BATCH < texts.length) await new Promise((resolve) => setImmediate(resolve));
  }
  return vecs;
}

/** 嵌入单条文本，返回其向量（便捷封装）。 */
export async function embedOne(text: string): Promise<Float32Array> {
  const [v] = await embed([text]);
  return v;
}

/** 预热：触发模型下载/加载（供用户"开启智能检索"时调用），失败不抛。 */
export async function warmupEmbedder(): Promise<boolean> {
  try {
    await getExtractor();
    return true;
  } catch {
    return false;
  }
}

/* ============================== 可切换的知识库嵌入源（用户 2026-07-03） ==============================
 * 用户：「向量模型不能从本地模型和各种配置好的云模型切换」——知识库检索的嵌入源现在可以在
 * **内置本地 bge-small-zh** 与 **用户自己配置的云端嵌入模型**（OpenAI 兼容 /embeddings）之间切换。
 *
 * 边界（改一处先摸全链的结论）：
 *   - **知识库向量检索**与**技能匹配·向量档**（2026-07-06 起）都吃这个开关：配了云端向量模型就走云端、
 *     没配回内置本地 bge-small-zh（用户：云端上百人并发，本地一台向量模型排队太长——配了云端就摊过去）。
 *     记忆语义召回仍固定用内置本地嵌入（逐轮低延迟的进程内缓存、不落盘）——待用户点头再对齐。
 *     这些切换都只在**用户显式配了云端向量模型**时生效，且与「换对话模型」两码事（鲁棒一门禁钉的是
 *     「召回绝不依赖对话大模型」那份解耦，本切换不碰对话模型、门禁三条断言原样有效）。
 *   - 向量文件带 sig 标签（见 vector-core）；技能匹配的进程内向量缓存也带 sig：换源后旧向量与新查询不同
 *     空间，绝不混算——知识库自动用存着的块原文重建（重建期间检索走关键词回退，功能不断）、技能匹配换源即
 *     以新源重算签名向量。
 *   - sig / 落盘文件**绝不含密钥**；远程调用 URL 不带密钥（Authorization 头），日志不打密钥。
 */

/** 知识库嵌入源描述：sig 标识"这批向量是谁算的"；remote 缺省＝内置本地模型。 */
export interface KbEmbedding {
  /** 嵌入源签名（落盘用）：本地＝'local:<模型ID>'，远程＝'remote:<baseURL>#<model>'。绝不含密钥。 */
  sig: string;
  remote?: { baseURL: string; apiKey?: string; model: string };
}

/** 内置本地嵌入的签名（旧向量文件没写 sig 的一律视同这个——历史数据全是本地模型算的）。 */
export const LOCAL_EMBED_SIG = `local:${ACTIVE_EMBED_MODEL_ID}`; // 缺省＝local:Xenova/bge-small-zh-v1.5（历史向量文件全是它）

/** 内置本地嵌入源（缺省）。 */
export const LOCAL_EMBEDDING: KbEmbedding = { sig: LOCAL_EMBED_SIG };

/** 远程嵌入单批上限：与本地 EMBED_BATCH 同口径，控请求体大小；批间让事件循环。
 *  T117：这仍是**默认上限**；云端若自报更小的每批上限（400「max N, got M」），按 sig 记住并当轮缩批——
 *  只缩每批条数，总条数一条不少（分更多批照发），绝不因此少嵌一块。 */
export const REMOTE_EMBED_BATCH = 16;
/** 单批远程嵌入超时·**后台默认**（毫秒）：知识库建索引 / 换源重建这类**后台吞吐**活——够慢网络、也绝不无限悬挂拖死建索引。 */
export const REMOTE_EMBED_TIMEOUT_MS = 60_000;
/**
 * 单批远程嵌入超时·**交互查询**（毫秒）：技能匹配·向量档、记忆语义/融合召回、知识库检索这三处都在**用户对话这一轮里同步跑**——
 * 云端向量模型一旦被上百人并发压慢/挂住，绝不能让这轮对话干等 60 秒。与技能·对话模型法「绝不卡死对话主流程」的上限 SKILL_LLM_TIMEOUT_MS(20s) 同口径：
 * 到点即中止本批 → 抛错 → 调用方**回落关键词**（技能/记忆）或**回落无 KB 注入·走关键词检索**（知识库），对话立即继续。后台建索引/换源重建仍用上面的 60s（吞吐优先）。
 */
export const REMOTE_EMBED_QUERY_TIMEOUT_MS = 20_000;

/**
 * 后台建索引 / 换源重建时，单批远程嵌入遇「瞬时失败」(429 限流 / 408 / 5xx 网关抖动 / 网络中断 / 超时) 的**最多退避重试次数**
 * （用户 2026-07-08·世昌 106 条真机：doubao-embedding-vision 文档少时能建、多了就「已建 0 块」——根因是条目一多、
 *  分批 /embeddings 请求成串打过去，云端极易短时限流；旧代码一次不退让就整库建不起来）。**只后台吞吐活重试**：
 *  交互查询（知识库检索 / 技能匹配·向量档 / 记忆语义召回）一律 0（default）——那三处要么秒回、要么立刻回落关键词，
 *  绝不为重试拖慢对话这一轮。永久错（4xx 非 429，如密钥无效/模型不对/请求过大）不重试、立即如实抛真因。
 */
export const REMOTE_EMBED_BUILD_RETRIES = 4;
/** 无 Retry-After 头时的指数退避基数（毫秒）：第 1/2/3/4 次重试等约 0.8s·1.6s·3.2s·6.4s。有 Retry-After 则听云端的（封顶 30s）。 */
const REMOTE_EMBED_BACKOFF_BASE_MS = 800;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** 只有这些状态码算「瞬时」、值得退避重试：429 限流、408 请求超时、5xx 网关/服务端抖动。其余 4xx（400/401/403/404）＝永久错，立即抛。 */
function isTransientEmbedStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}
/** 解析 Retry-After 头（秒数或 HTTP-date）→ 毫秒；无头回 null（改走指数退避）。封顶 30s，防异常的超长值把建索引挂死。 */
function parseRetryAfterMs(resp: Response): number | null {
  const h = resp.headers.get('retry-after');
  if (h == null) return null;
  const secs = Number(h.trim());
  if (Number.isFinite(secs)) return Math.min(Math.max(0, secs * 1000), 30_000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.min(Math.max(0, at - Date.now()), 30_000) : null;
}

/**
 * 远程嵌入（OpenAI 兼容 POST {baseURL}/embeddings）：分批请求、按 index 归位、**逐向量 L2 归一化**。
 * 归一化是硬要求：检索侧余弦=点积的前提是向量已归一，而各家云端返回是否归一没有保证——
 * 这里统一归一，本地/远程两路在检索侧才是同一套语义。任何一批（重试用尽后）仍失败即抛错（调用方决定回退），绝不静默丢块。
 * retries＝**瞬时失败**（限流/网关抖动/网络中断/超时）的退避重试次数（default 0＝不重试）：后台建索引/换源重建传
 *   REMOTE_EMBED_BUILD_RETRIES 骑过短时限流，交互查询传 0（失败即回落关键词、绝不拖慢对话）。永久错（4xx 非 429）一律不重试、立即抛真因。
 */
export async function embedRemote(
  remote: { baseURL: string; apiKey?: string; model: string },
  texts: string[],
  timeoutMs: number = REMOTE_EMBED_TIMEOUT_MS,
  retries = 0,
  policy: OutboundPolicy = {},
): Promise<Float32Array[]> {
  if (!texts.length) return [];
  const base = remote.baseURL.replace(/\/+$/, '');
  const api = embeddingApi(remote);
  // T117 健康表的键：与 embedding-source.resolveKbEmbedding 的 sig 逐字一致（**绝不含密钥**）。
  const sig = `remote:${base}#${remote.model}`;

  type Once = { ok: true; items: Item[] } | { ok: false; retry: boolean; retryAfterMs: number | null; error: string };
  // 单次尝试：把「值不值得重试」(瞬时状态码 / 网络异常) 与「云端原话」一并回给上层，永不在此处自行重试。
  const once = async (batch: string[]): Promise<Once> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await smartFetch(api.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(remote.apiKey ? { Authorization: `Bearer ${remote.apiKey}` } : {}),
        },
        body: api.body(batch),
        signal: ctrl.signal,
      }, policy);
      // 16 条高维向量的 JSON 可超过 1 MB，不能截断合法响应再解析。
      const raw = await resp.text();
      if (raw.length > 8 * 1024 * 1024) return { ok: false, retry: false, retryAfterMs: null, error: '远程嵌入响应过大' };
      let data: { data?: Item[] | Item; error?: { message?: string } };
      try {
        data = JSON.parse(raw) as typeof data;
      } catch {
        return { ok: false, retry: isTransientEmbedStatus(resp.status), retryAfterMs: parseRetryAfterMs(resp), error: `远程嵌入返回非 JSON（HTTP ${resp.status}）` };
      }
      if (!resp.ok) {
        const msg = (data.error && data.error.message) || `HTTP ${resp.status}`;
        return { ok: false, retry: isTransientEmbedStatus(resp.status), retryAfterMs: parseRetryAfterMs(resp), error: `远程嵌入失败：${msg}` };
      }
      return { ok: true, items: api.items(data.data) };
    } catch (e) {
      // 网络中断 / 超时(abort)：瞬时，值得退避重试（后台建索引时）。
      return { ok: false, retry: true, retryAfterMs: null, error: (e as Error).message || '网络异常' };
    } finally {
      clearTimeout(timer);
    }
  };
  /** T117：云端自报的「每批最多几条」。抛出它＝调用方就地缩批**重试本批**，绝不把整次调用判死。 */
  class MaxBatchError extends Error {
    constructor(public readonly max: number, msg: string) {
      super(msg);
    }
  }
  // 单批 POST（含瞬时失败退避重试）：成功回 items；永久失败或重试用尽即抛真因（含云端原话，便于面板/日志如实点破）。
  const postBatch = async (batch: string[]): Promise<Item[]> => {
    for (let attempt = 0; ; attempt++) {
      const r = await once(batch);
      if (r.ok) return r.items;
      if (!(retries > 0 && attempt < retries && r.retry)) {
        // T117 失败分类：① 云端自报每批上限 → 学下来、当轮缩批重试（不记冷却，这不是"源坏了"）；
        //   ② 永久错（非 429/408/5xx）→ 记云端原话 + 冷却，面板如实显示、日志只打这一条；③ 瞬时错不记账。
        const n = parseMaxBatch(r.error);
        if (n && n < batch.length) throw new MaxBatchError(n, r.error);
        noteFail(sig, r.error, !r.retry);
        if (!r.retry) {
          const msg = `云端嵌入源不可用（已冷却 ${EMBED_COOLDOWN_MS / 60_000} 分钟·到点自动半开重试）：${embedErrorCn(r.error, remote.model)}`;
          if (shouldWarnOnce(msg)) log.warn(msg); // 同一原因 10 分钟内只记一条（并发的几路同时失败不刷成好几行）
        }
        throw new Error(r.error);
      }
      const delay = r.retryAfterMs != null ? r.retryAfterMs : REMOTE_EMBED_BACKOFF_BASE_MS * 2 ** attempt;
      log.info(`远程嵌入瞬时失败（${r.error}），第 ${attempt + 1}/${retries} 次退避重试，等 ${delay}ms`);
      await sleep(delay);
    }
  };

  const vecs: Float32Array[] = [];
  // T117：起手步长＝默认上限与「这个源学到的上限」取小者；本轮学到更小的就地降步、重试本批（至多降一次/批，防死循环）。
  let step = api.single ? 1 : Math.max(1, Math.min(REMOTE_EMBED_BATCH, batchOf(sig) || REMOTE_EMBED_BATCH));
  for (let start = 0; start < texts.length; start += step) {
    let batch = texts.slice(start, start + step);
    let items: Item[];
    try {
      items = await postBatch(batch);
    } catch (e) {
      if (!(e instanceof MaxBatchError)) throw e;
      noteBatchLimit(sig, e.max, REMOTE_EMBED_BATCH);
      step = Math.max(1, Math.min(step, e.max));
      log.info(`云端嵌入源自报每批上限 ${e.max}：已按 sig 记住并当轮缩批重发（总条数一条不少，只是分更多批）`);
      batch = texts.slice(start, start + step);
      items = await postBatch(batch); // 缩批后重试本批；再失败就照常抛真因
    }
    if (items.length !== batch.length) throw new Error(`远程嵌入条数不符：发 ${batch.length} 回 ${items.length}`);
    // 按 index 归位（协议允许乱序返回），逐向量 L2 归一化。
    const ordered: Float32Array[] = new Array(batch.length);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const idx = it?.index === undefined ? i : it.index;
      if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length || ordered[idx]) throw new Error('远程嵌入返回 index 错乱');
      const emb = it?.embedding;
      if (!validVector(emb)) throw new Error('远程嵌入返回缺 embedding 向量或向量数值无效');
      if (emb.length !== (vecs[0]?.length ?? items[0].embedding?.length)) throw new Error('远程嵌入返回向量维度不一致');
      const v = Float32Array.from(emb);
      let norm = 0;
      for (let k = 0; k < v.length; k++) norm += v[k] * v[k];
      norm = Math.sqrt(norm);
      if (norm > 0) for (let k = 0; k < v.length; k++) v[k] = v[k] / norm;
      ordered[idx] = v;
    }
    for (const v of ordered) {
      if (!v) throw new Error('远程嵌入返回 index 错乱');
      vecs.push(v);
    }
    if (start + step < texts.length) await new Promise((resolve) => setImmediate(resolve));
  }
  noteOk(sig); // 全部批次成功＝这个源是好的：健康表清零（含半开探测成功那一次）
  return vecs;
}

/**
 * 按嵌入源分发：remote 有值走云端 /embeddings，否则内置本地模型。两路输出都是归一化向量。
 * timeoutMs：单批远程嵌入超时——省略＝后台默认 60s（建索引/重建）；交互查询（技能/记忆/知识库检索）传
 * REMOTE_EMBED_QUERY_TIMEOUT_MS(20s) 收紧，云端压慢也绝不卡死对话这一轮。本地进程内嵌入无网络、忽略此参。
 * retries：瞬时失败（限流/网关抖动/超时）退避重试次数——后台建索引/换源重建传 REMOTE_EMBED_BUILD_RETRIES 骑过短时限流，
 *   交互查询省略（0）＝失败即回落关键词、绝不重试拖慢对话。本地嵌入无网络、忽略此参。
 */
export async function embedWith(
  emb: KbEmbedding,
  texts: string[],
  timeoutMs?: number,
  retries = 0,
): Promise<Float32Array[]> {
  if (!emb.remote) return embed(texts);
  // ★T117 铁律 0 分流：冷却**只短路交互查询**（retries===0＝技能匹配/记忆召回/知识库检索——这三处本就 catch
  //   回落关键词，短路只是把「白等一次必失败的请求」省掉，能力零损失、日志不再刷屏）。
  //   后台建索引 / 换源重建 / 用户手点重试（retries > 0）**照旧真发请求**——绝不因为在冷却期就让用户「建不了索引」，
  //   那是把「本来能做到的事」换成「做不到＋一句提示」。冷却到点时 cooledDown 自己会放 1 次半开探测。
  if (retries === 0 && cooledDown(emb.sig)) throw new Error('嵌入源冷却中：' + healthOf(emb.sig).reason);
  return embedRemote(emb.remote, texts, timeoutMs, retries);
}
