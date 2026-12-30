import fs from 'node:fs';
import { clampInt } from '../core/strbits.js';
import path from 'node:path';

/**
 * 运行日志（05 篇模块 13 / 权限 logs）：列出 / 读取后端按天落盘的运行日志，供排障用。
 *
 * 安全红线：**只读 logs 目录**，严防路径穿越——账号 / 令牌 / 密钥 / .env 等敏感文件绝不可被读到。
 * 日志在 logger 写盘时已脱敏（sk-…/Bearer/密钥键值）；本端只负责"安全地把这些日志文件取出来"。
 * 只读、不写不删；按行尾截断，最多返回最后 N 行 / N KB，避免大文件吃内存。
 *
 * 注意：日志文件是**全后端共享**的运行记录（非按用户隔离的数据），权限键 logs 控制谁能看；
 * 已落盘内容统一脱敏，故所有有 logs 权限者看到的是同一份脱敏日志，符合"排障"定位。
 */

/** 单个日志文件的元信息（列表用）。 */
export interface LogFileMeta {
  /** 文件名（如 app-2026-06-12.log）；对外只暴露文件名，不暴露绝对路径。 */
  name: string;
  /** 字节数。 */
  size: number;
  /** 最后修改时间（毫秒）。 */
  mtime: number;
}

/** 解析出的一行日志。 */
export interface LogLine {
  /** 行号（从文件实际行计，1 起；过滤后仍保留原始行号便于定位）。 */
  n: number;
  /** 级别（解析失败/续行归为空串，前端按"其它"显示）。 */
  level: string;
  /** 原始整行文本（已是脱敏后的内容）。 */
  text: string;
}

export interface ReadResult {
  name: string;
  size: number;
  mtime: number;
  /** 是否因超限被从头截断（只取了尾部）。 */
  truncated: boolean;
  /** 实际返回的总行数（过滤前；用于提示"共扫描 N 行"）。 */
  scanned: number;
  lines: LogLine[];
}

/** 只认这一种命名：app-YYYY-MM-DD.log。既是白名单，也天然挡掉任何穿越 / 隐藏文件。 */
const FILE_RE = /^app-\d{4}-\d{2}-\d{2}\.log$/;

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
type Level = (typeof LEVELS)[number];
function isLevel(v: string): v is Level {
  return (LEVELS as readonly string[]).includes(v);
}

/** 读取上限：最多回最后这么多行、且不超过这么多字节（防大文件吃内存）。 */
const MAX_LINES = 5000;
const DEFAULT_LINES = 500;
const MAX_BYTES = 2 * 1024 * 1024; // 2MB 尾部

/** 从一行里抽级别：匹配 `[LEVEL]`（logger 落盘格式 `ISO [LEVEL] (scope) msg`）。 */
function parseLevel(line: string): string {
  const m = /\[(DEBUG|INFO|WARN|ERROR)\]/.exec(line);
  return m ? m[1].toLowerCase() : '';
}

export interface ReadOptions {
  /** 只看某级别及以上（如 warn → warn+error）；不传则全看。 */
  minLevel?: string;
  /** 关键字（大小写不敏感，子串匹配整行）；不传则不过滤。 */
  keyword?: string;
  /** 最多返回最后多少行（夹紧到 [1, MAX_LINES]）。 */
  limit?: number;
}

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export class LogsStore {
  /** logs 目录绝对路径；未开启文件日志时为 null（端点返回空列表，不报错）。 */
  private readonly dir: string | null;
  constructor(logDir: string | null) {
    this.dir = logDir ? path.resolve(logDir) : null;
  }

  /** 是否已启用文件日志（前端据此提示"日志尚未生成"）。 */
  get enabled(): boolean {
    return this.dir !== null;
  }

  /**
   * 把外部传入的文件名解析成 logs 目录内的安全绝对路径；任何越界 / 非法命名一律拒绝（返回 null）。
   * 三重防线：① 白名单正则（只允许 app-日期.log）；② basename 必须与原串相等（挡掉 a/b、../x 等）；
   * ③ resolve 后必须仍落在 logs 目录内（dir + sep 前缀校验）。
   */
  private resolveSafe(name: unknown): string | null {
    if (!this.dir) return null;
    if (typeof name !== 'string') return null;
    const raw = name.trim();
    if (!raw || !FILE_RE.test(raw)) return null;
    // 命名里不含分隔符，basename 必等于原串；不等说明有人塞了路径片段。
    if (path.basename(raw) !== raw) return null;
    const full = path.resolve(this.dir, raw);
    const root = this.dir.endsWith(path.sep) ? this.dir : this.dir + path.sep;
    if (full !== path.join(this.dir, raw)) return null;
    if (!full.startsWith(root)) return null;
    return full;
  }

  /** 列出 logs 目录内的日志文件（按文件名倒序＝最新的在前）；目录不存在 / 未启用时返回空。 */
  list(): { enabled: boolean; files: LogFileMeta[] } {
    if (!this.dir) return { enabled: false, files: [] };
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return { enabled: true, files: [] };
    }
    const files: LogFileMeta[] = [];
    for (const name of names) {
      if (!FILE_RE.test(name)) continue; // 只列受控命名，敏感 / 杂项文件天然排除
      try {
        const st = fs.statSync(path.join(this.dir, name));
        if (!st.isFile()) continue;
        files.push({ name, size: st.size, mtime: st.mtimeMs });
      } catch {
        /* 单个文件 stat 失败跳过，不影响整体 */
      }
    }
    files.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    return { enabled: true, files };
  }

  /**
   * 读取某日志文件的尾部内容，按级别 / 关键字过滤。
   * @returns null 表示文件名非法 / 越界 / 不存在（端点据此回 404，不泄露目录细节）。
   */
  read(name: unknown, opts: ReadOptions = {}): ReadResult | null {
    const full = this.resolveSafe(name);
    if (!full) return null;
    let st: fs.Stats;
    try {
      st = fs.statSync(full);
      if (!st.isFile()) return null;
    } catch {
      return null;
    }

    // 只读尾部 MAX_BYTES：大文件不整体进内存。从尾部偏移开始读，丢掉可能被切断的首行。
    const start = st.size > MAX_BYTES ? st.size - MAX_BYTES : 0;
    let raw = '';
    try {
      const fd = fs.openSync(full, 'r');
      try {
        const len = st.size - start;
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, start);
        raw = buf.toString('utf-8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
    const bytesTruncated = start > 0;
    if (bytesTruncated) {
      // 丢掉第一段可能不完整的行
      const nl = raw.indexOf('\n');
      if (nl >= 0) raw = raw.slice(nl + 1);
    }

    const allLines = raw.split('\n');
    // split 末尾若有空串（文件以 \n 结尾）去掉
    if (allLines.length && allLines[allLines.length - 1] === '') allLines.pop();

    // 行号基准：若是尾部截断，无法精确知道前面有多少行，行号从 1 起对"返回的这批"计数。
    const scanned = allLines.length;

    const minLevel = typeof opts.minLevel === 'string' && isLevel(opts.minLevel) ? opts.minLevel : null;
    const minOrder = minLevel ? ORDER[minLevel] : 0;
    const kw = typeof opts.keyword === 'string' ? opts.keyword.trim().toLowerCase() : '';

    const limit = clampInt(opts.limit, DEFAULT_LINES, 1, MAX_LINES);

    const matched: LogLine[] = [];
    for (let i = 0; i < allLines.length; i++) {
      const text = allLines[i];
      const level = parseLevel(text);
      if (minOrder > 0) {
        // 有级别的按级别过滤；无级别（续行/解析失败）在设了过滤时一并隐藏，避免噪声。
        if (!level || ORDER[level as Level] < minOrder) continue;
      }
      if (kw && !text.toLowerCase().includes(kw)) continue;
      matched.push({ n: i + 1, level, text });
    }

    // 只回最后 limit 条
    const lines = matched.length > limit ? matched.slice(matched.length - limit) : matched;

    return {
      name: path.basename(full),
      size: st.size,
      mtime: st.mtimeMs,
      truncated: bytesTruncated || matched.length > limit,
      scanned,
      lines,
    };
  }
}

