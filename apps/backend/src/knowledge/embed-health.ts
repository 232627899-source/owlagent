/**
 * 云端嵌入源健康表（T117·2026-09-05）：按**嵌入源签名**（sig＝`remote:<baseURL>#<model>`，绝不含密钥）记
 *  ① 上次永久错的**云端原话** + 冷却到点；② 云端自己声明的每批上限（400「max N, got M」学到的 N）。
 *
 * 为什么要它：模型名写错（404）这类**永久错**，原先每条消息都照打一次请求、每条都在日志刷一行 WARN，
 * 用户却在面板上看不到真因。有了它——一条 WARN + 面板如实显示云端原话，修好即自动消失。
 *
 * ★铁律 0（绝不弱化能力）三条自检：
 *  · 冷却**只短路交互查询**（技能匹配/记忆召回/知识库检索——这三处本就 catch 回落关键词，能力零损失）；
 *    后台建索引 / 换源重建 / 用户手点重试**照旧真发请求**，绝不把「能建索引」变成「做不到＋一句提示」；
 *  · 缩批只缩**每批条数**，总条数一条不少（分更多批照发），REMOTE_EMBED_BATCH 仍是默认上限；
 *  · 嵌入源配置一变 sig 就变、健康表按 sig 存 → **换模型即刻重试、不等冷却**。
 */

/** 永久错的冷却时长（毫秒）：到点放 1 次半开探测，成功即整条清零。 */
export const EMBED_COOLDOWN_MS = 600_000;

/** 某个嵌入源此刻的健康。ok=true＝没记过永久错（默认态）。 */
export interface EmbedHealth {
  ok: boolean;
  /** 云端原话（永久错时的真因，如 `远程嵌入失败：model not found`）。ok 时为空串。 */
  reason: string;
  /** 冷却到点时间戳（0＝不在冷却）。 */
  until: number;
  /** 从云端学到的每批上限（缺省＝没学到，走 REMOTE_EMBED_BATCH）。 */
  batch?: number;
}

interface HealthState extends EmbedHealth {
  /** 半开中：已放 1 次探测出去，这次再失败就重新冷却。 */
  halfOpen: boolean;
}

const health = new Map<string, HealthState>();
const listeners = new Set<(entries: Array<[string, EmbedHealth]>) => void>();

/** 表一变就播报（跨线程同步用：vector-store 注册一次，把 snapshot 下发给 worker）。绝不因回调出错影响主流程。 */
function fire(): void {
  if (!listeners.size) return;
  const snap = snapshot();
  for (const cb of listeners) {
    try {
      cb(snap);
    } catch {
      /* 同步失败不影响嵌入主流程 */
    }
  }
}

/** 注册健康表变更回调（跨线程同步）。返回注销函数。 */
export function onHealthChange(cb: (entries: Array<[string, EmbedHealth]>) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

const st = (sig: string): HealthState => {
  let s = health.get(sig);
  if (!s) {
    s = { ok: true, reason: '', until: 0, halfOpen: false };
    health.set(sig, s);
  }
  return s;
};

/** 这个嵌入源此刻的健康（默认全绿）。 */
export function healthOf(sig: string): EmbedHealth {
  const s = health.get(sig);
  if (!s) return { ok: true, reason: '', until: 0 };
  return { ok: s.ok, reason: s.reason, until: s.until, ...(s.batch ? { batch: s.batch } : {}) };
}

/**
 * 记一次失败。permanent＝真·永久错（非 429/408/5xx）才进冷却——瞬时抖动只当没发生，
 * 绝不因为一次限流就把这个源判死。
 */
export function noteFail(sig: string, reason: string, permanent: boolean, now = Date.now()): void {
  if (!permanent) return;
  const s = st(sig);
  s.ok = false;
  s.reason = String(reason || '').slice(0, 500);
  s.until = now + EMBED_COOLDOWN_MS;
  s.halfOpen = false;
  fire();
}

/** 记一次成功（含半开探测成功）：整条清零，只保留学到的每批上限（那是云端的硬约束、与健康无关）。 */
export function noteOk(sig: string, now = Date.now()): void {
  const s = health.get(sig);
  if (!s) return;
  void now;
  if (s.ok && !s.until && !s.halfOpen) return; // 本来就全绿：不空播报
  s.ok = true;
  s.reason = '';
  s.until = 0;
  s.halfOpen = false;
  fire();
}

/**
 * 这个源此刻是否「冷却中」（调用方据此短路交互查询）。
 * 到点则置半开并**放行 1 次探测**——模型一修好即刻回准，绝不干等满 10 分钟。
 */
export function cooledDown(sig: string, now = Date.now()): boolean {
  const s = health.get(sig);
  if (!s || s.ok || s.until <= 0) return false;
  if (now < s.until) return true;
  s.until = 0;
  s.halfOpen = true;
  fire();
  return false;
}

/** 这个源记住的「每批最多几条」（没学到＝0，调用方用自己的默认上限）。 */
export function batchOf(sig: string): number {
  return health.get(sig)?.batch || 0;
}

/** 学到云端声明的每批上限（clamp 到 [1, max]）。只缩不放：学到的值绝不超过调用方给的默认上限。 */
export function noteBatchLimit(sig: string, n: number, max: number): void {
  const v = Math.max(1, Math.min(Math.floor(n), max));
  const s = st(sig);
  if (s.batch === v) return;
  s.batch = v;
  fire();
}

/**
 * 从云端原话里抠出「每批最多几条」。抠不出返回 null——**绝不猜**：猜错会白白把批变小、拖慢建索引。
 * 覆盖两类常见措辞：「max 10, got 16」「maximum is 8 ... got 20」与「batch size ... 8」。
 */
export function parseMaxBatch(msg: string): number | null {
  const s = String(msg || '');
  const m1 = /max(?:imum)?\s*(?:batch(?:\s*size)?\s*)?(?:is|of|:|=)?\s*(\d{1,4})\b[\s\S]{0,60}?got\s*(\d{1,5})/i.exec(s);
  if (m1) {
    const n = Number(m1[1]);
    const got = Number(m1[2]);
    if (n >= 1 && got > n) return n; // 「上限 N、实发 M」且 M>N 才算数（否则不是这类错）
  }
  const m2 = /batch\s*size[^0-9]{0,20}(\d{1,4})/i.exec(s);
  if (m2) {
    const n = Number(m2[1]);
    if (n >= 1) return n;
  }
  return null;
}

/** 整表快照（跨线程同步用）。 */
export function snapshot(): Array<[string, EmbedHealth]> {
  return [...health.keys()].map((k) => [k, healthOf(k)] as [string, EmbedHealth]);
}

/** 并入别的线程送来的健康表（取**更新的那份**：冷却到点更晚、或学到的批更小者为准）。不触发回调，免得来回反弹。 */
export function merge(entries: Array<[string, EmbedHealth]>): void {
  for (const [sig, h] of entries || []) {
    const s = st(sig);
    if (h.until > s.until || (!h.ok && s.ok)) {
      s.ok = h.ok;
      s.reason = h.reason;
      s.until = h.until;
      s.halfOpen = false;
    }
    if (h.batch && (!s.batch || h.batch < s.batch)) s.batch = h.batch;
  }
}

/** 仅供测试重置（生产代码绝不调用）。 */
export function _resetForTest(): void {
  health.clear();
}
