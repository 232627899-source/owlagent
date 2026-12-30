import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { safeSeg } from '../core/strbits.js';
import { copyDirSync } from '../core/copy-dir.js';

/**
 * 篇18§6 内置浏览器·长任务「采集仓」：抓抖音 / 快手评论、长列表这类**可能跑几天、上千万字**的活。
 *
 * 用户 2026-07-15「临时工作台」改造：按「任务名」分一个**临时文件夹**，抓取过程看得见、收尾即清空：
 *  - 每抓到一批**新内容**就在该任务夹里存一份「批次-序号.md」（随时可打开核对进度）；另有一份实时「进度.md」；
 *  - 按行去重、增量落盘：已抓过的（含同一页里重复出现的一级 / 二级评论——只要文字相同就算同一条）自动跳过、绝不重复存；
 *    崩了 / 重启 / 断网都不丢；同名任务续抓＝断点重续（接着上次没抓过的继续）；
 *  - finalize 汇总成 Word（默认每卷≤100 万字）后 **自动删除这个任务的临时文件夹、释放磁盘**（见引擎 tool_harvest 收尾）；
 *  - 长期没动静的废弃任务（没人 finalize）由 TTL 兜底清理，防临时夹长期占磁盘。
 *
 * 抓取动作本身由内置浏览器**现场执行**（相当于「临时抓取脚本」现用现跑、跑完即散、本就不落脚本文件）——故临时夹里
 * 只有抓到的内容（批次-*.md）+ 进度说明，没有需要额外清理的脚本残留。
 */
const BATCH_RE = /^批次-(\d+)\.md$/;
const PROGRESS_FILE = '进度.md';
const META_FILE = 'meta.json';
// 废弃任务临时夹的兜底过期：14 天没动静即清（防无人 finalize 收尾的临时夹长期占磁盘）。给足余量，
// 免得跨天 / 暂停几日的正常长任务被误清；真正收尾的走 finalize 即时清、不靠这条。
const STALE_MS = 14 * 24 * 60 * 60 * 1000;

/** T105 · 采集仓构造选项。 */
export interface HarvestStoreOpts {
  /** 「这个账号是不是管理员」——只用于「公开模式上线前留下的旧裸目录归谁」这一件事（见 adoptLegacyForAdmin）。
   *  不传＝谁都不认领旧裸目录（安全侧只会更严：旧件原样留在盘上、到期由 sweepStale 按 TTL 收）。 */
  isAdminAccount?: (name: string) => boolean;
}

export class HarvestStore {
  private readonly dir: string;
  private readonly seen = new Map<string, Set<string>>(); // 任务 → 已存行哈希集（懒加载、增量去重，内存）
  private readonly chars = new Map<string, number>(); // 任务 → 累计字数（增量维护，免每次 append/status 重读整堆文件）
  private readonly seq = new Map<string, number>(); // 任务 → 下一个「批次-序号.md」的序号（续抓时从已有批次接着编）
  private readonly isAdminAccount?: (name: string) => boolean;

  constructor(appDataRoot: string, opts?: HarvestStoreOpts) {
    this.isAdminAccount = opts?.isAdminAccount;
    this.dir = path.join(appDataRoot, 'browser-harvest');
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {
      /* 已存在 */
    }
    try {
      this.sweepStale(); // 启动即兜底清一遍：废弃任务夹 + 旧版散落在根目录的 .txt/.meta.json（防长期占磁盘）
    } catch {
      /* 清理是 best-effort，绝不因它挡后端启动 */
    }
  }

  // 任务名 → 安全文件夹名（净化非法字符 + 限长 + 附原名短哈希防撞）。
  private safe(task: string): string {
    const base =
      (task || 'harvest')
        .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60) || 'harvest';
    const tag = createHash('sha1').update(task || '').digest('hex').slice(0, 8);
    return base + '_' + tag;
  }
  /**
   * T105 · 工作区段（公开模式下的账号分区）：
   *  · `ws === ''` ＝ 本地 / 桌面单机（也含公开模式下的管理员显式不分区场景）→ 返回空串，
   *    taskDir 回落**原来的裸路径**，与改造前逐字节同路径：零迁移、零回归、长任务续抓期不改路径。
   *  · 非空 ＝ 公开模式的账号段。净化后**必须再缀原串短哈希**——否则账号 `r_x` 与角色键 `r:x`
   *    会被 safeSeg 抹成同一个目录名、隔离当场穿帮。
   *  另加固定前缀 `ws_`：把「工作区夹」与「旧裸任务夹」在同一层里彻底分开（safe(task) 与 wsSeg(ws)
   *  用的是两套净化规则，不加前缀时 ws='alice' 与 task='alice' 会算出同一个目录名）。
   */
  private wsSeg(ws: string): string {
    if (!ws) return '';
    return 'ws_' + safeSeg(ws, 'ws') + '_' + createHash('sha1').update(ws).digest('hex').slice(0, 8);
  }
  private taskDir(ws: string, task: string): string {
    const seg = this.wsSeg(ws);
    return seg ? path.join(this.dir, seg, this.safe(task)) : path.join(this.dir, this.safe(task));
  }
  /** 三个内存 Map 的键：**必须带 ws 段**——只按 task 作键的话，A 先 append 过，B 的 status
   *  会直接命中 A 的计数缓存（内存级越权，比目录级更隐蔽）。 */
  private cacheKey(ws: string, task: string): string {
    return this.wsSeg(ws) + '|' + this.safe(task); // 竖线两侧都不可能出现（safeSeg 只留安全字符、safe(task) 把竖线净化成下划线）＝分隔无歧义
  }
  // 把任意待删路径夹死在采集仓根内——绝不因构造异常越界删到根外（安全红线）。
  private within(p: string): boolean {
    const root = path.resolve(this.dir);
    const rp = path.resolve(p);
    return rp === root || rp.startsWith(root + path.sep);
  }
  private h(s: string): string {
    return createHash('sha1').update(s).digest('hex');
  }
  private metaFileOf(dir: string): string {
    return path.join(dir, META_FILE);
  }
  // 列出某任务夹里的「批次-序号.md」，按序号数值排序（不靠字典序，序号位数变了也不会错序）。
  private batchFiles(dir: string): Array<{ n: number; file: string }> {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const out: Array<{ n: number; file: string }> = [];
    for (const nm of names) {
      const m = BATCH_RE.exec(nm);
      if (m) out.push({ n: parseInt(m[1], 10), file: path.join(dir, nm) });
    }
    out.sort((a, b) => a.n - b.n);
    return out;
  }

  /**
   * T105 迁移·**只搬管理员的、只复制不删**：公开模式上线前留下的裸目录属于「切公开模式之前用这台机的人」＝管理员。
   *   普通账号永远不认领裸目录——否则 B 只要起一个和 A 同名的任务就白捡 A 的抓取成果（跨租户泄漏）。
   *   复制而非 rename：旧目录原样留在盘上（数据只增不减），到期由 sweepStale 按 TTL 收。
   *   任何异常一律吞掉、退回「新目录为空」——**绝不因迁移失败挡住采集**。
   */
  private adoptLegacyForAdmin(ws: string, task: string): void {
    if (!ws || !this.isAdminAccount || !this.isAdminAccount(ws)) return;
    try {
      const newDir = this.taskDir(ws, task);
      if (fs.existsSync(newDir)) return;
      const oldDir = path.join(this.dir, this.safe(task)); // 改造前的裸路径
      if (!fs.existsSync(oldDir) || !this.within(oldDir)) return;
      if (!this.looksLikeTaskDir(oldDir)) return; // 只认真正的任务夹，绝不把别人的工作区整棵搬走
      fs.mkdirSync(path.dirname(newDir), { recursive: true });
      copyDirSync(oldDir, newDir);
    } catch {
      /* 迁移是加分项：搬不动就当没搬（新目录空着照常从头抓），旧件原样留在盘上 */
    }
  }

  private loadSeen(ws: string, task: string): Set<string> {
    const key = this.cacheKey(ws, task);
    let set = this.seen.get(key);
    if (set) return set;
    this.adoptLegacyForAdmin(ws, task);
    set = new Set<string>();
    let chars = 0;
    let maxN = 0;
    for (const bf of this.batchFiles(this.taskDir(ws, task))) {
      if (bf.n > maxN) maxN = bf.n;
      try {
        const c = fs.readFileSync(bf.file, 'utf8');
        chars += c.length;
        for (const line of c.split('\n')) {
          const t = line.trim();
          if (t) set.add(this.h(t));
        }
      } catch {
        /* 单个批次读不了就跳过，不连累整仓 */
      }
    }
    this.seen.set(key, set);
    this.chars.set(key, chars);
    this.seq.set(key, maxN + 1);
    return set;
  }

  private readMeta(ws: string, task: string): { checkpoint?: string; updatedAt?: number } {
    try {
      return JSON.parse(fs.readFileSync(this.metaFileOf(this.taskDir(ws, task)), 'utf8')) as { checkpoint?: string; updatedAt?: number };
    } catch {
      return {};
    }
  }
  private writeMeta(ws: string, task: string, meta: { checkpoint?: string; updatedAt?: number }): void {
    const dir = this.taskDir(ws, task);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.metaFileOf(dir), JSON.stringify(meta), 'utf8');
  }

  // 实时刷新「进度.md」——让用户随时打开临时夹就能看见抓到哪儿了（计数走内存增量、不重扫大文件）。
  private writeProgress(ws: string, task: string): void {
    const key = this.cacheKey(ws, task);
    const dir = this.taskDir(ws, task);
    const meta = this.readMeta(ws, task);
    const batches = Math.max(0, (this.seq.get(key) || 1) - 1);
    const lines = this.seen.get(key)?.size || 0;
    const chars = this.chars.get(key) || 0;
    let when = '';
    try {
      when = new Date().toLocaleString('zh-CN');
    } catch {
      when = new Date().toISOString();
    }
    const body =
      `# 采集进度 · ${task}\n\n` +
      `- 已抓批次：${batches} 批\n` +
      `- 累计条数：${lines} 条\n` +
      `- 累计字数：约 ${chars} 字\n` +
      `- 最近进度：${meta.checkpoint || '（无）'}\n` +
      `- 更新时间：${when}\n\n` +
      `> 这是「${task}」的临时工作台。抓取动作由内置浏览器现场执行（相当于临时抓取脚本现用现跑、跑完即散、不落脚本文件）。\n` +
      `> 每抓到一批**新内容**就在本文件夹里存一份「批次-序号.md」；已抓过的（含同一页里重复的一级 / 二级评论）自动去重、绝不重复存。\n` +
      `> 用 finalize 汇总成 Word 收尾后，这个临时文件夹会**自动删除**、释放磁盘。\n`;
    try {
      fs.writeFileSync(path.join(dir, PROGRESS_FILE), body, 'utf8');
    } catch {
      /* 进度文件写失败不影响采集主流程 */
    }
  }

  /** 增量去重追加（按行）；有新内容就单独存成一份「批次-序号.md」、**落盘后即不丢**。返回本次新增行数 + 累计。
   *  首参 ws＝工作区段：''＝本地/单机（裸路径·与改造前逐字节同路径）；非空＝公开模式的账号分区（T105）。 */
  append(ws: string, task: string, text: string): { added: number; totalChars: number; totalLines: number } {
    const key = this.cacheKey(ws, task);
    const set = this.loadSeen(ws, task);
    const add: string[] = [];
    const addHashes: string[] = [];
    const pending = new Set<string>(); // 本批内去重（同一段里重复行只存一次）；先不动 set，落盘成功才提交
    for (const raw of String(text || '').split('\n')) {
      const t = raw.trim();
      if (!t) continue;
      const hh = this.h(t);
      if (set.has(hh) || pending.has(hh)) continue;
      pending.add(hh);
      addHashes.push(hh);
      add.push(t);
    }
    if (add.length) {
      const dir = this.taskDir(ws, task);
      fs.mkdirSync(dir, { recursive: true });
      const seq = this.seq.get(key) || 1;
      const written = add.join('\n') + '\n';
      const name = '批次-' + String(seq).padStart(4, '0') + '.md';
      // 先落盘、成功后再计入"已存集 + 字数 + 序号"：万一写盘抛错（磁盘满 / 无权限 / 路径异常），去重集不被污染，
      // AI 重试同一批不会被误判"已存过"而静默丢弃——绝不丢产出。
      fs.writeFileSync(path.join(dir, name), written, 'utf8');
      this.seq.set(key, seq + 1);
      for (const hh of addHashes) set.add(hh);
      this.chars.set(key, (this.chars.get(key) || 0) + written.length);
      const meta = this.readMeta(ws, task);
      meta.updatedAt = Date.now();
      this.writeMeta(ws, task, meta);
      this.writeProgress(ws, task);
    }
    // 增量计数（不重读整堆批次文件）：unique 行数 = 去重集大小、字数 = 增量累计——上千万字也不卡、不阻塞后端。
    return { added: add.length, totalChars: this.chars.get(key) || 0, totalLines: set.size };
  }

  status(ws: string, task: string): { totalChars: number; totalLines: number; checkpoint: string; updatedAt: number; folder: string } {
    const key = this.cacheKey(ws, task);
    const set = this.loadSeen(ws, task); // 确保去重集 + 字数计数已加载（首次读一次盘，之后全增量、不再重读）
    const meta = this.readMeta(ws, task);
    return {
      totalChars: this.chars.get(key) || 0,
      totalLines: set.size,
      checkpoint: meta.checkpoint || '',
      updatedAt: meta.updatedAt || 0,
      folder: this.taskDir(ws, task), // 让引擎把「临时工作台在哪」如实告诉用户
    };
  }

  setCheckpoint(ws: string, task: string, note: string): void {
    this.loadSeen(ws, task); // 先把计数加载好，进度.md 才写得准
    const meta = this.readMeta(ws, task);
    meta.checkpoint = String(note || '');
    meta.updatedAt = Date.now();
    this.writeMeta(ws, task, meta);
    this.writeProgress(ws, task);
  }

  /** 取第 part 卷内容（把各批次按序拼起来、按行切、每卷 ≤maxChars，默认 100 万字）+ 总卷数——供汇总成 Word 分卷。 */
  chunk(ws: string, task: string, part: number, maxChars: number): { part: number; totalParts: number; text: string; totalChars: number } {
    let c = '';
    for (const bf of this.batchFiles(this.taskDir(ws, task))) {
      try {
        c += fs.readFileSync(bf.file, 'utf8');
      } catch {
        /* 跳过读不了的批次 */
      }
    }
    const max = Math.max(10000, Math.floor(maxChars) || 1000000);
    const chunks: string[] = [];
    let cur = '';
    for (const line of c.split('\n')) {
      if (cur.length + line.length + 1 > max && cur) {
        chunks.push(cur);
        cur = '';
      }
      cur += line + '\n';
    }
    if (cur.trim()) chunks.push(cur);
    const total = chunks.length || 1;
    const idx = Math.min(Math.max(1, Math.floor(part) || 1), total) - 1;
    return { part: idx + 1, totalParts: total, text: chunks[idx] || '', totalChars: c.length };
  }

  /** 任务收尾后删掉它的临时工作台文件夹、释放磁盘（用户 2026-07-15）。只在采集仓根内操作、绝不越界。 */
  cleanup(ws: string, task: string): { removed: boolean } {
    const key = this.cacheKey(ws, task);
    const dir = this.taskDir(ws, task);
    let removed = false;
    if (this.within(dir) && path.resolve(dir) !== path.resolve(this.dir)) {
      try {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
          removed = true;
        }
      } catch {
        /* best-effort：删不掉也别报错打断收尾 */
      }
    }
    this.seen.delete(key);
    this.chars.delete(key);
    this.seq.delete(key);
    return { removed };
  }

  /** 这一层是不是「任务夹」：有 meta.json、或有「批次-*.md」/「进度.md」即是。三样都没有 → 是工作区夹（要下钻）。 */
  private looksLikeTaskDir(dir: string): boolean {
    try {
      if (fs.existsSync(this.metaFileOf(dir))) return true;
      return fs.readdirSync(dir).some((n) => BATCH_RE.test(n) || n === PROGRESS_FILE);
    } catch {
      return false;
    }
  }
  /** 单个任务夹的过期判定与清理（原逻辑逐字保留）：优先按 meta.updatedAt，读不到退回文件夹 mtime。 */
  private sweepTaskDir(dir: string, now: number, maxAgeMs: number): number {
    let last = 0;
    try {
      const meta = JSON.parse(fs.readFileSync(this.metaFileOf(dir), 'utf8')) as { updatedAt?: number };
      last = meta.updatedAt || 0;
    } catch {
      last = 0;
    }
    if (!last) last = fs.statSync(dir).mtimeMs;
    if (now - last > maxAgeMs) {
      fs.rmSync(dir, { recursive: true, force: true });
      return 1;
    }
    return 0;
  }
  /** 工作区夹（公开模式的账号段）：下钻一层逐个任务判过期；**绝不**按工作区夹自身的 mtime 整棵删。
   *  只有「里面一个子项都不剩」且空壳自身也过期，才把空壳收掉（空壳不计进 removed——它不是数据）。 */
  private sweepWorkspaceDir(dir: string, now: number, maxAgeMs: number): number {
    let removed = 0;
    let kids: fs.Dirent[] = [];
    try {
      kids = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const kid of kids) {
      const full = path.join(dir, kid.name);
      if (!this.within(full)) continue;
      try {
        if (kid.isDirectory()) {
          if (this.looksLikeTaskDir(full)) removed += this.sweepTaskDir(full, now, maxAgeMs); // 深度封 1 层：再往下不认，交给任务夹自己
        } else if (/\.txt$/.test(kid.name) || /\.meta\.json$/.test(kid.name)) {
          if (now - fs.statSync(full).mtimeMs > maxAgeMs) {
            fs.rmSync(full, { force: true });
            removed++;
          }
        }
      } catch {
        /* 单个清理失败跳过、不影响其余 */
      }
    }
    try {
      if (!fs.readdirSync(dir).length && now - fs.statSync(dir).mtimeMs > maxAgeMs) fs.rmdirSync(dir);
    } catch {
      /* 空壳收不掉无所谓：它不占什么磁盘，也绝不影响下次采集 */
    }
    return removed;
  }

  /**
   * 兜底清理：删长期没动静的废弃任务临时夹 + 旧版散落在根目录的 .txt/.meta.json（升级前遗留、现在的代码不再产生）。
   * 防无人 finalize 收尾的临时件长期占磁盘。默认 14 天没动静即清。
   */
  sweepStale(maxAgeMs: number = STALE_MS): { removed: number } {
    let removed = 0;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return { removed: 0 };
    }
    const now = Date.now();
    for (const ent of entries) {
      const full = path.join(this.dir, ent.name);
      if (!this.within(full) || path.resolve(full) === path.resolve(this.dir)) continue;
      try {
        if (ent.isDirectory()) {
          // ★T105：分区后根目录里既可能是**任务夹**（本地裸路径 / 旧件），也可能是**工作区夹**（公开模式的账号段）。
          //   工作区夹里没有 meta.json → 老逻辑会退回它自身的 mtime，一扫就把某个账号**整棵采集树**（含今天刚抓的）
          //   连根删掉。故先判是哪一种：工作区夹**下钻一层**逐个任务判，全清光且空壳自身也过期才删空壳。
          if (this.looksLikeTaskDir(full)) {
            removed += this.sweepTaskDir(full, now, maxAgeMs);
          } else {
            removed += this.sweepWorkspaceDir(full, now, maxAgeMs);
          }
        } else if (/\.txt$/.test(ent.name) || /\.meta\.json$/.test(ent.name)) {
          // 旧版散落文件（升级前遗留）：过期即删，释放磁盘。
          if (now - fs.statSync(full).mtimeMs > maxAgeMs) {
            fs.rmSync(full, { force: true });
            removed++;
          }
        }
      } catch {
        /* 单个清理失败跳过、不影响其余 */
      }
    }
    return { removed };
  }
}
