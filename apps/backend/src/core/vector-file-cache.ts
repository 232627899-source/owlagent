/**
 * 向量落盘缓存（2026-09-21·首响提速②「重启后第一句慢 4~6 秒」）。
 *
 * 病根（真机账本 + 实测）：记忆条目、技能签名这类「按文本嵌入」的小向量以前**只在进程内存里**缓存——后端一重启，
 * 每个工作区的第一句话都要把全部技能签名重新算一遍向量才能开口（125 条实测 3.3 秒、79 条 2.9 秒，外加模型加载 0.4~0.9 秒），
 * 账本里 17% 的轮次「装配」耗时 2~6 秒就是这么来的（p50 只有 56 毫秒）。
 * 现在算过一次就写进数据目录（memory-vectors.json / skills-vectors.json），下一个进程只需读文件（几 MB、几十毫秒）。
 *
 * 口径：
 *  · 键＝调用方给的自然键（嵌入源签名 + 文本 / 签名摘要），落盘前先 sha256 成摘要——**文件里只有摘要与向量，不存明文**；
 *    换嵌入源（本地 / 云端）时键自然不同，跨源绝不混算（与各 store 内存缓存同一条规矩）。
 *  · 纯缓存：读不到 / 读坏了 → 从空开始（重新嵌入即可），绝不抛错影响对话；写盘防抖 1.5 秒、原子替换；
 *    条数封顶按「最近用到」淘汰（老条目先走）。
 *  · 首次 get / set 才懒读文件（启动零成本）；读一次进内存，之后 get 零 IO。
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJsonSafe, writeJsonAtomic } from './safe-store.js';
import { createLogger } from './logger.js';

const log = createLogger('vector-file-cache');

interface StoredEntry {
  /** base64(Float32Array) */
  v: string;
  /** 最近一次用到的时刻（毫秒）——封顶淘汰按它 */
  t: number;
}
interface StoredFile {
  v: 1;
  entries: Record<string, StoredEntry>;
}

/** 落盘条数封顶（记忆 ≤ 每类 200 条 × 工作区数、技能百余条 × 工作区数，两万条足够；超了按最近用到淘汰）。 */
export const VECTOR_FILE_CACHE_CAP = 20_000;
/** 写盘防抖：一轮里连着 set 几十条只写一次。 */
const FLUSH_DEBOUNCE_MS = 1500;

function b64FromVec(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}
function vecFromB64(s: string): Float32Array | null {
  const buf = Buffer.from(s, 'base64');
  if (!buf.length || buf.length % 4) return null;
  const out = new Float32Array(buf.length / 4);
  new Uint8Array(out.buffer).set(buf); // 拷一份：Buffer 池的底层 ArrayBuffer 不保证 4 字节对齐
  return out;
}

export class VectorFileCache {
  private readonly mem = new Map<string, { v: Float32Array; t: number }>();
  private loaded = false;
  private dirty = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly file: string,
    private readonly cap = VECTOR_FILE_CACHE_CAP,
  ) {}

  /** 自然键 → 落盘摘要（文件里不存明文）。 */
  static keyOf(key: string): string {
    return createHash('sha256').update(key).digest('hex');
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let d: StoredFile | null = null;
    try {
      d = readJsonSafe<StoredFile | null>(this.file, null);
    } catch (e) {
      log.warn(`向量缓存读不出来、从空开始（重新嵌入即可）：${path.basename(this.file)}：${(e as Error).message}`);
      return;
    }
    if (!d || typeof d !== 'object' || !d.entries || typeof d.entries !== 'object') return;
    for (const [h, e] of Object.entries(d.entries)) {
      if (!e || typeof e.v !== 'string') continue;
      const v = vecFromB64(e.v);
      if (v) this.mem.set(h, { v, t: Number(e.t) || 0 });
    }
  }

  get(key: string): Float32Array | undefined {
    this.load();
    const e = this.mem.get(VectorFileCache.keyOf(key));
    if (!e) return undefined;
    e.t = Date.now();
    return e.v;
  }

  set(key: string, v: Float32Array): void {
    this.load();
    this.mem.set(VectorFileCache.keyOf(key), { v, t: Date.now() });
    this.dirty = true;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, FLUSH_DEBOUNCE_MS);
      this.timer.unref?.();
    }
  }

  size(): number {
    this.load();
    return this.mem.size;
  }

  /** 立即落盘（测试 / 关停前用）；没有改动就什么都不写。写不成只记一行、留着下次再写，绝不影响对话。 */
  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    if (this.mem.size > this.cap) {
      const byAge = [...this.mem.entries()].sort((a, b) => a[1].t - b[1].t);
      for (let i = 0; i < byAge.length - this.cap; i++) this.mem.delete(byAge[i][0]);
    }
    const entries: Record<string, StoredEntry> = {};
    for (const [h, e] of this.mem) entries[h] = { v: b64FromVec(e.v), t: e.t };
    const data: StoredFile = { v: 1, entries };
    try {
      writeJsonAtomic(this.file, data);
    } catch (e) {
      this.dirty = true;
      log.warn(`向量缓存没写成（下次再试，不影响对话）：${path.basename(this.file)}：${(e as Error).message}`);
    }
  }
}
