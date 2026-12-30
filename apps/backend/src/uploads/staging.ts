import path from 'node:path';
import { clampFileName, safeSeg as safeSegShared } from '../core/strbits.js'; // 2026-08-28 体检收口
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensureDir } from '../config/paths.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('uploads');

/** 单个文件大小上限（流式落盘，不进内存）。默认 4GB（与媒体上传同口径）；env 覆盖。 */
const MAX_FILE_BYTES = Number(process.env.OWLAGENT_MAX_UPLOAD_BYTES) || 4 * 1024 * 1024 * 1024;
/** 单个暂存区（一次「上传文件夹」）累计总大小上限。默认 6GB；env 覆盖。 */
const MAX_TOTAL_BYTES = Number(process.env.OWLAGENT_STAGING_MAX_BYTES) || 6 * 1024 * 1024 * 1024;
/** 单个暂存区文件数上限（防海量小文件把 inode / 内存打爆）。默认 5000；env 覆盖。 */
const MAX_FILES = Number(process.env.OWLAGENT_STAGING_MAX_FILES) || 5000;
/** 暂存区留存时长（超时清理、释放服务器磁盘）。默认 24 小时；env 覆盖。 */
const STAGING_TTL_MS = Number(process.env.OWLAGENT_STAGING_TTL_MS) || 24 * 3600 * 1000;

/** stagingId 必须是 randomUUID 生成的严格 uuid（据此杜绝任何目录穿越）。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StagingStats {
  files: number;
  bytes: number;
}

/**
 * 「上传文件夹暂存区」（云端 / 公开模式专用）。
 *
 * 用户需求：云端模式没有本机「系统选择框」，通过域名访问的用户要整理**自己电脑**里的资料，
 * 只能把本地文件夹**上传**到服务器暂存区，再交给现成的「整理成知识库」流水线跑（产出走同源下载 + 一键导入）。
 *
 * 安全红线（08 篇「绝不外泄服务端文件系统」）：
 *  · 用户**永远不提供服务器路径**，只上传文件（拿到不透明 stagingId＝uuid）＋ 每个文件的相对路径；
 *  · 暂存目录一律由服务端按「用户专属安全目录名 ＋ uuid」生成，落在 <appDataRoot>/uploads-staging/ 内；
 *  · 相对路径逐段净化、拒 `..` / 绝对路径 / 穿越，最终再断言仍落在 src 根内（纵深防御）；
 *  · 属主天然隔离——路径里的用户段来自请求者自己的 profileDir，别的用户算出的段不同、够不到你的暂存区；
 *  · 单文件 / 单区总量 / 文件数三重配额，超限即中止并清残；超时自动清理释放磁盘。
 * 本地 / 桌面模式用不到它（那边直接选本机文件夹），零回归。
 */
export class UploadStagingStore {
  private readonly root: string;
  /** 内存里的「本区累计用量」计数器（key＝userSeg/stagingId）：同一进程内**串行上传**时无竞态，供配额即时判定。 */
  private counters = new Map<string, StagingStats>();

  constructor(appDataRoot: string) {
    this.root = path.join(appDataRoot, 'uploads-staging');
    ensureDir(this.root);
  }

  /** 目录名净化：只留安全字符、绝不穿越（与 MediaStore.safeSeg 同口径）。 */
  private safeSeg(s: string, fallback: string): string {
    return safeSegShared(s, fallback);
  }
  private userSeg(profileDir: string): string {
    return this.safeSeg(profileDir, 'default');
  }
  private counterKey(userSeg: string, stagingId: string): string {
    return userSeg + '/' + stagingId;
  }

  /** 一个暂存区的绝对根路径（校验 stagingId 是合法 uuid、断言仍在 root 内；非法 → null）。 */
  private stagingRoot(profileDir: string, stagingId: string): string | null {
    if (!UUID_RE.test(stagingId || '')) return null;
    const dir = path.join(this.root, this.userSeg(profileDir), stagingId);
    const rootWithSep = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
    if (!dir.startsWith(rootWithSep)) return null; // 纵深防御：绝不越出暂存根
    return dir;
  }

  /** 开一个新暂存区：建 <root>/<userSeg>/<uuid>/{src,work}、写 meta.json；返回 stagingId。 */
  begin(profileDir: string): { stagingId: string } {
    const stagingId = randomUUID();
    const base = this.stagingRoot(profileDir, stagingId)!; // 刚生成的 uuid 必合法
    ensureDir(path.join(base, 'src'));
    ensureDir(path.join(base, 'work'));
    try {
      fs.writeFileSync(
        path.join(base, 'meta.json'),
        JSON.stringify({ createdAt: Date.now(), owner: this.userSeg(profileDir), files: 0, bytes: 0 }),
        'utf-8',
      );
    } catch {
      /* meta 写失败不影响上传；sweep 会退回按目录 mtime 判龄 */
    }
    this.counters.set(this.counterKey(this.userSeg(profileDir), stagingId), { files: 0, bytes: 0 });
    return { stagingId };
  }

  /** ★stability-22（2026-09-12 审查发现）：用量计数同步进 meta.json——重启后配额不从零重计（内存计数器只是快路径）。 */
  private persistCounter(base: string, cur: StagingStats): void {
    try {
      const mf = path.join(base, 'meta.json');
      let meta: Record<string, unknown> = {};
      try { meta = JSON.parse(fs.readFileSync(mf, 'utf8')) as Record<string, unknown>; } catch { /* 没有/坏了就重建 */ }
      meta.files = cur.files;
      meta.bytes = cur.bytes;
      fs.writeFileSync(mf, JSON.stringify(meta), 'utf8');
    } catch {
      /* 计数落盘失败不影响上传本身（读侧漏了会在读回时按目录扫描重建） */
    }
  }

  /** 读不到内存/落盘计数时按目录真扫重建（重启后第一眼的诚实口径）。 */
  private rebuildCounter(base: string): StagingStats {
    let files = 0;
    let bytes = 0;
    const src = path.join(base, 'src');
    const walk = (dir: string) => {
      let ents: fs.Dirent[];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else {
          try { files += 1; bytes += fs.statSync(p).size; } catch { /* 半途被删不计 */ }
        }
      }
    };
    walk(src);
    return { files, bytes };
  }

  /** 该暂存区「源文件」根（上传的文件落这里）。不存在 / 非法 → null。 */
  resolveSrc(profileDir: string, stagingId: string): string | null {
    const base = this.stagingRoot(profileDir, stagingId);
    if (!base) return null;
    const src = path.join(base, 'src');
    try {
      return fs.statSync(src).isDirectory() ? src : null;
    } catch {
      return null;
    }
  }

  /** 该暂存区「工作区」（引擎归集 / 抽 md / 落成品的可写目录）。不存在则建。非法 → null。 */
  resolveWork(profileDir: string, stagingId: string): string | null {
    const base = this.stagingRoot(profileDir, stagingId);
    if (!base) return null;
    return ensureDir(path.join(base, 'work'));
  }

  /** 系统自己放的元数据：访达的 ._ 附属文件和 .DS_Store、压缩包里的 __MACOSX、Windows 的缩略图缓存。不是用户的资料。 */
  private isSystemJunk(rel: string): boolean {
    const parts = (rel || '').replace(/\\/g, '/').split('/').map((p) => p.trim());
    const name = parts[parts.length - 1] || '';
    return parts.includes('__MACOSX') || name.startsWith('._') || /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(name);
  }

  /** 相对路径净化：正斜杠分段、拒空 / `.` / `..`，每段去非法字符（保留中文），限长；全空 → null。 */
  private safeRel(rel: string): string[] | null {
    const parts = (rel || '').replace(/\\/g, '/').split('/');
    const out: string[] = [];
    for (const raw of parts) {
      const seg = raw.trim();
      if (!seg || seg === '.') continue;
      if (seg === '..') return null; // 穿越，拒
      const clean = seg.replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/^\.+/, '').slice(0, 180);
      if (!clean) return null;
      out.push(clampFileName(clean));
    }
    return out.length ? out : null;
  }

  /**
   * 流式写入一个上传文件到 <src>/<safeRel>：边收边写、不进内存；三重配额（单文件 / 总量 / 文件数）；
   * 超限即中止并删残。返回落盘字节数。**同一暂存区请前端串行上传**（内存计数器据此无竞态）。
   */
  async writeFile(
    profileDir: string,
    stagingId: string,
    rel: string,
    readable: Readable,
  ): Promise<{ bytes: number }> {
    const src = this.resolveSrc(profileDir, stagingId);
    if (!src) throw new Error('暂存区不存在或已过期，请重新上传');
    if (this.isSystemJunk(rel)) {
      // 收下但不落盘。原先会去掉开头的点再存，「._报告.docx」就成了一份打不开的「_报告.docx」，混进资料里。
      readable.resume();
      return { bytes: 0 };
    }
    const segs = this.safeRel(rel);
    if (!segs) throw new Error('文件路径不合法');

    const key = this.counterKey(this.userSeg(profileDir), stagingId);
    const cur = this.counters.get(key) || { files: 0, bytes: 0 };
    // 配额即时判定（写前，同步）——串行上传下无竞态。
    if (cur.files + 1 > MAX_FILES) throw new Error(`文件数超过上限（${MAX_FILES} 个）`);
    if (cur.bytes >= MAX_TOTAL_BYTES)
      throw new Error(`本次上传总量超过上限（${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)}MB）`);
    const totalBudget = MAX_TOTAL_BYTES - cur.bytes;
    const perFileMax = Math.min(MAX_FILE_BYTES, totalBudget);

    const abs = path.join(src, ...segs);
    const srcWithSep = src.endsWith(path.sep) ? src : src + path.sep;
    if (!abs.startsWith(srcWithSep)) throw new Error('文件路径越界'); // 纵深防御：净化后仍必须落在 src 内
    ensureDir(path.dirname(abs));

    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > perFileMax) {
          // 区分是「单文件太大」还是「本次总量到顶」，给人话。
          return cb(
            new Error(
              bytes > MAX_FILE_BYTES
                ? `单个文件超过上限（${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）`
                : `本次上传总量超过上限（${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)}MB）`,
            ),
          );
        }
        cb(null, chunk);
      },
    });
    try {
      await pipeline(readable, limiter, fs.createWriteStream(abs));
    } catch (e) {
      try {
        fs.unlinkSync(abs); // 清掉写了一半的残文件，绝不留垃圾
      } catch {
        /* 残文件不存在 / 已删，忽略 */
      }
      throw e;
    }
    cur.files += 1;
    cur.bytes += bytes;
    this.counters.set(key, cur);
    this.persistCounter(this.stagingRoot(profileDir, stagingId)!, cur); // stability-22：落 meta.json，重启不丢账
    return { bytes };
  }

  /** 本暂存区累计用量：先内存（快），没有就读 meta.json，再没有就按目录真扫重建（重启后第一眼也如实）。 */
  stats(profileDir: string, stagingId: string): StagingStats | null {
    const base = this.stagingRoot(profileDir, stagingId);
    if (!base) return null;
    const key = this.counterKey(this.userSeg(profileDir), stagingId);
    const c = this.counters.get(key);
    if (c) return { ...c };
    // stability-22：重启后内存是空的——读 meta.json 里落盘的账；读不到再扫盘重建并回填内存
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(base, 'meta.json'), 'utf8')) as { files?: number; bytes?: number };
      if (typeof meta.files === 'number' && typeof meta.bytes === 'number') {
        const rebuilt = { files: meta.files, bytes: meta.bytes };
        this.counters.set(key, rebuilt);
        return { ...rebuilt };
      }
    } catch { /* meta 没有/坏了 → 扫盘 */ }
    // 属主隔离红线：目录压根不存在（别人名下的 stagingId）→ null，绝不扫盘造一份空账冒充存在
    try {
      if (!fs.statSync(path.join(base, 'src')).isDirectory()) return null;
    } catch {
      return null;
    }
    const scanned = this.rebuildCounter(base);
    this.counters.set(key, scanned);
    return { ...scanned };
  }

  /** 删掉整个暂存区（用完即清 / 取消上传）。幂等；非法 stagingId → false。 */
  remove(profileDir: string, stagingId: string): boolean {
    const base = this.stagingRoot(profileDir, stagingId);
    if (!base) return false;
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    this.counters.delete(this.counterKey(this.userSeg(profileDir), stagingId));
    return true;
  }

  /**
   * 清理超时暂存区（释放服务器磁盘）：遍历 <root>/<用户>/<uuid>，按 meta.createdAt（读不到退回目录 mtime）判龄，
   * 超过 ttl 的整个删掉。只在 root 内动、绝不越界。返回删除个数。
   */
  sweep(ttlMs: number = STAGING_TTL_MS): number {
    let removed = 0;
    const now = Date.now();
    let userDirs: string[];
    try {
      userDirs = fs.readdirSync(this.root);
    } catch {
      return 0;
    }
    for (const u of userDirs) {
      const udir = path.join(this.root, u);
      let ids: string[];
      try {
        if (!fs.statSync(udir).isDirectory()) continue;
        ids = fs.readdirSync(udir);
      } catch {
        continue;
      }
      for (const id of ids) {
        const base = path.join(udir, id);
        let age = Infinity;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(base, 'meta.json'), 'utf-8')) as { createdAt?: number };
          if (typeof meta.createdAt === 'number') age = now - meta.createdAt;
        } catch {
          try {
            age = now - fs.statSync(base).mtimeMs;
          } catch {
            age = Infinity;
          }
        }
        if (age > ttlMs) {
          try {
            fs.rmSync(base, { recursive: true, force: true });
            removed += 1;
            this.counters.delete(this.counterKey(u, id));
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (removed) log.info(`清理超时上传暂存区 ${removed} 个（释放磁盘）`);
    return removed;
  }
}
