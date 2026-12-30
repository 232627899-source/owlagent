import fs from 'node:fs';
import path from 'node:path';
import { PROGRAM_ROOT } from '../config/paths.js'; // T108：密钥形态真源与引擎同一份文件

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN_LEVEL: LogLevel =
  (process.env.OWLAGENT_LOG_LEVEL as LogLevel) || (process.env.OWLAGENT_DEBUG ? 'debug' : 'info');

/** 日志脱敏：写盘/输出前抹掉密钥、令牌等敏感值，防机密随日志泄露（09 篇 1.8）。 */
const REDACT_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  // 2026-09-27 自检深挖（飞书组件的报错把请求体整段带进了启动输出）：请求体是 JSON 字符串里再套一层 JSON，引号被转义成 \"——
  //   原先只认没转义的引号，这种写法里的 app_secret 原样落了盘。现在引号前可带一个反斜杠，值里遇到引号或反斜杠即止。
  /((?:\\?")?(?:api[_-]?key|token|secret|password|passwd|appsecret|access[_-]?key)(?:\\?")?\s*[:=]\s*\\?")[^"\\]+(\\?")/gi,
];

// ★T108 密钥形态真源：engine/owlagent_engine/secret_shapes.json（引擎 csafety.py 读同一份编译，拒绝代输）。
//   SECRET_SHAPES_FALLBACK 是同内容兜底——真源读不到 / 坏了绝不让脱敏消失（fail-safe）；
//   两者一致由 test/security/secret-shapes-parity.test.ts 逐条钉死。
const SECRET_SHAPES_FALLBACK =
  '-----BEGIN[A-Z ]*PRIVATE KEY-----|\\bsk-[A-Za-z0-9_-]{16,}|\\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\\bgithub_pat_[A-Za-z0-9_]{20,}|\\bglpat-[A-Za-z0-9_-]{18,}|\\bxox[baprs]-[A-Za-z0-9-]{10,}|\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b|\\bLTAI[A-Za-z0-9]{16,}|\\bAKID[A-Za-z0-9]{16,}|\\bAIza[A-Za-z0-9_-]{30,}|\\bnpm_[A-Za-z0-9]{30,}|\\bSG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}|\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{8,}|\\b(?:xprv|yprv|zprv|tprv|uprv|vprv)[1-9A-HJ-NP-Za-km-z]{60,}|\\b[5KL][1-9A-HJ-NP-Za-km-z]{50,51}\\b';
/** 密钥形态真源路径（安装包与开发树同一布局：<程序根>/engine/owlagent_engine/）。 */
export const SHAPES_SPEC_FILE = path.join(PROGRAM_ROOT, 'engine', 'owlagent_engine', 'secret_shapes.json');
function loadShapes(): string {
  try {
    const raw = JSON.parse(fs.readFileSync(SHAPES_SPEC_FILE, 'utf8')) as { shapes?: Array<{ pattern?: unknown }> };
    const pats = (raw.shapes ?? []).map((s) => String(s.pattern ?? '')).filter((s) => s.trim());
    if (!pats.length) throw new Error('shapes 为空');
    return pats.join('|');
  } catch {
    return SECRET_SHAPES_FALLBACK;
  }
}
/**
 * 十几种密钥形态合并成**一条** alternation：一趟扫描抹全。
 * 绝不允许为了“模式多了怕慢”给日志行加长度上限 / 只扫前 N 字符——
 * 那等于“超长日志行不脱敏”，是拿安全换性能。
 */
const SECRET_SHAPES = new RegExp('(?:' + loadShapes() + ')', 'g');

/** 带结构的敏感位：保住外壳、只把值打码。
 *  切勿混进 REDACT_PATTERNS——那个回调只认“0 个或 2 个捕获组”，单捕获组会掉进 '***' 分支把整段吃掉。 */
const STRUCTURED: Array<[RegExp, string]> = [
  // URL userinfo：http://user:pass@h、vless://<uuid>@h 都算（scheme 与主机保住，排障还看得出连的是哪台）
  [/(:\/\/)[^\s/@]+@/g, '$1***@'],
  // 查询参数里的密钥值（只换值不换参数名，非敏感参数不误伤）
  [/([?&](?:key|token|sig|signature|secret|password|passwd|pwd|appsecret|access_token|refresh_token|api[_-]?key)=)[^&\s"'<>]+/gi, '$1***'],
];

export function redact(text: string): string {
  let out = text;
  for (const re of REDACT_PATTERNS) {
    out = out.replace(re, (...args: unknown[]) => {
      // String.replace 回调实参为 (match, ...捕获组, offset, 整串)。
      // 有捕获组的模式（键=值形式）：前两参即字符串捕获组 → 保留外壳、只把值换成 ***；
      // 无捕获组的模式（sk-… / Bearer …）：第二参是 offset(number) → 整段替换为 ***。
      // 切勿用 `p2 !== undefined` 判别：无捕获组时该参恰是「整串」（非 undefined），
      // 会误走保留分支把整行原样回填——密钥不仅没脱敏反而泄露（曾埋此坑）。
      const g1 = args[1];
      const g2 = args[2];
      return typeof g1 === 'string' && typeof g2 === 'string' ? `${g1}***${g2}` : '***';
    });
  }
  // 密钥形态：整段换 ***，前后文一个字不动（排障信息不能连坐）。
  out = out.replace(SECRET_SHAPES, '***');
  // 带结构的敏感位：只换值、保住外壳（还看得出连的是哪台、请求的是哪个参数）。
  for (const [re, rep] of STRUCTURED) out = out.replace(re, rep);
  return out;
}

/**
 * 同长度抹除：规则与 redact 同一套，只是把密钥值换成等长（按 UTF-8 字节数）的星号——文件总长度一个字节不变。
 * 给「已经落了盘的日志 / 崩溃现场」原地清旧账用：看护进程还在往文件末尾追加时，原地覆写前面的字节不会挤掉它新写的内容。
 */
export function maskSecretsSameLength(text: string, unit: 'utf8' | 'char' = 'utf8'): string {
  // unit='char'：调用方按单字节解码（latin1）读的文件——一个字符就是一个字节，星号按字符数给（文件里混着乱码字节也照样对得上）
  const stars = (s: string): string => '*'.repeat(unit === 'char' ? s.length : Buffer.byteLength(s, 'utf8'));
  let out = text;
  for (const re of REDACT_PATTERNS) {
    out = out.replace(re, (...args: unknown[]) => {
      const m = String(args[0]);
      const g1 = args[1];
      const g2 = args[2];
      return typeof g1 === 'string' && typeof g2 === 'string' ? `${g1}${stars(m.slice(g1.length, m.length - g2.length))}${g2}` : stars(m);
    });
  }
  out = out.replace(SECRET_SHAPES, (m) => stars(m));
  out = out.replace(/(:\/\/)([^\s/@]+)@/g, (_m, a: string, b: string) => `${a}${stars(b)}@`);
  out = out.replace(/([?&](?:key|token|sig|signature|secret|password|passwd|pwd|appsecret|access_token|refresh_token|api[_-]?key)=)([^&\s"'<>]+)/gi, (_m, a: string, b: string) => `${a}${stars(b)}`);
  return out;
}

/** 正在由 emit 写的那一行（已脱敏）：控制台守卫不再重复扫。 */
let emitting = false;

/**
 * 控制台输出守卫（2026-09-27 自检深挖）：第三方组件自己往控制台打的东西（不走本日志器）会被看护进程原样接进启动输出，
 * 崩溃时又被抄进「现场」、打进备份包——飞书组件就这样把应用密钥写进了文件。这里给 stdout / stderr 套一层同一把脱敏尺；
 * 本日志器自己写的行已经脱过，不再重复扫。脱敏出岔子也照原样写（绝不吞输出）。
 */
export function redactingWrite<F extends (chunk: never, ...rest: never[]) => boolean>(orig: F): F {
  const wrapped = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
    let c = chunk;
    if (!emitting) {
      try {
        if (typeof c === 'string') c = redact(c);
        else if (c instanceof Uint8Array) {
          const s = Buffer.from(c).toString('utf8');
          const r = redact(s);
          if (r !== s) c = Buffer.from(r, 'utf8');
        }
      } catch {
        c = chunk;
      }
    }
    return (orig as unknown as (this: unknown, ...a: unknown[]) => boolean).call(this, c, ...rest);
  };
  return wrapped as unknown as F;
}

export function installConsoleRedaction(): void {
  for (const stream of [process.stdout, process.stderr]) {
    const tagged = stream as NodeJS.WriteStream & { __owlRedacting?: boolean };
    if (tagged.__owlRedacting) continue;
    tagged.__owlRedacting = true;
    stream.write = redactingWrite(stream.write.bind(stream)) as typeof stream.write;
  }
}

function safeStringify(v: unknown): string {
  try {
    if (typeof v === 'string') return v;
    // 2026-08-22 真机：Error 实例 JSON.stringify 只剩 {}（无枚举属性），启动失败这类关键日志变成空壳、
    // 排障信息全丢（那次双开抢端口就只落了「后端启动失败 {}」）。Error 一律拆成可读文本（带 errno code）。
    if (v instanceof Error) {
      const code = (v as NodeJS.ErrnoException).code;
      return `${v.name}: ${v.message}${code ? ` (code=${code})` : ''}`;
    }
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * 文件日志（05 篇模块 13 / 运行日志）：除 stdout/stderr 外，按天追加写一份到磁盘，供"运行日志"端点排障读取。
 * 默认关闭——只有 `initFileLog(dir)` 显式开启后才落盘，向后兼容（createLogger/emit 签名不变；
 * 早于 init 创建的 logger 也会在 init 后开始落盘，因为 emit 每次都读模块级 sink）。
 */
let logDir: string | null = null;
let currentDay = '';
let currentFd: number | null = null;
let curFileSize = 0; // 当天日志文件已写字节数（开文件时按真实大小校准、每写一行累加；纯内存计数，免每行 stat）

/** 单文件体量上限与轮转后保留量（08 篇第 17 条：超约 3MB 截断、只留最近约 2000 行，防"多角色反复重启刷爆日志"）。 */
const MAX_LOG_BYTES = 3 * 1024 * 1024; // 触发轮转的上限（约 3MB）
const KEEP_TAIL_BYTES = 2 * 1024 * 1024; // 轮转后最多保留尾部约 2MB（留余量，避免超长行导致频繁轮转）
const KEEP_TAIL_LINES = 2000; // 且最多保留最近约 2000 行（与字节上限取更紧的那个）

/** 文件名按天：app-YYYY-MM-DD.log（用本地日期，与用户所见时间一致）。 */
function dayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 关闭当前日志文件句柄（跨天滚动 / 进程退出前调用）。失败静默——日志不该拖垮主流程。 */
function closeFd(): void {
  if (currentFd !== null) {
    try {
      fs.closeSync(currentFd);
    } catch {
      /* 忽略：句柄已失效也无妨 */
    }
    currentFd = null;
  }
}

/** 开启文件日志：建好 logs 目录、记下根路径；具体文件按天惰性打开。可重复调用（幂等）。 */
export function initFileLog(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    logDir = dir;
  } catch {
    // 建目录失败就保持纯 stdout/stderr，绝不因日志落盘失败而影响后端运行。
    logDir = null;
  }
}

/** 文件日志根目录（供 logs 模块只读该目录、防越界读到敏感文件）。未开启则为 null。 */
export function getLogDir(): string | null {
  return logDir;
}

/** 关闭文件日志并复位（进程优雅退出 / 重新初始化用）：放掉句柄、清空根路径与计数。幂等、失败静默。 */
export function closeFileLog(): void {
  closeFd();
  logDir = null;
  currentDay = '';
  curFileSize = 0;
}

/**
 * 当天日志涨过上限时就地"瘦身"：只保留尾部最近约 KEEP_TAIL_LINES 行（且不超 KEEP_TAIL_BYTES）。
 * 防 08 篇第 17 条所述"多角色反复重启刷爆日志"。任何失败都静默吞掉、绝不影响主流程（与本模块一贯做法一致）。
 * 同步执行——Node 单线程 + 本模块全用 *Sync，瘦身期间无并发写，安全；reader（logs/store.ts）只读尾部、能容首行被切。
 */
function rotateCurrent(): void {
  if (!logDir || !currentDay) return;
  const file = path.join(logDir, `app-${currentDay}.log`);
  try {
    closeFd(); // 先放句柄：Windows 上持句柄改名会失败
    const st = fs.statSync(file);
    const readBytes = Math.min(st.size, KEEP_TAIL_BYTES);
    const start = st.size - readBytes;
    let raw: string;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(readBytes);
      fs.readSync(fd, buf, 0, readBytes, start);
      raw = buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
    if (start > 0) {
      // 尾部窗口的首行可能被切断，丢掉它只留完整行
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : raw;
    }
    let lines = raw.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length > KEEP_TAIL_LINES) lines = lines.slice(lines.length - KEEP_TAIL_LINES);
    const kept = lines.length ? lines.join('\n') + '\n' : '';
    // 原子替换：写临时文件再 rename，避免瘦身中途崩溃损坏当天日志
    const tmp = file + '.rotating';
    fs.writeFileSync(tmp, kept, { mode: 0o644 });
    fs.renameSync(tmp, file);
    curFileSize = Buffer.byteLength(kept);
  } catch {
    // 瘦身失败：放弃本次并重置计数，避免每行都重试成失败风暴；句柄已关，下次 append 自会按当天重开。
    curFileSize = 0;
  }
}

/** 把一行写进当天日志文件；跨天自动滚动到新文件、单文件涨过上限自动瘦身。任何失败都静默吞掉，不影响主流程。 */
function appendToFile(line: string): void {
  if (!logDir) return;
  try {
    const day = dayKey(new Date());
    if (day !== currentDay || currentFd === null) {
      closeFd();
      currentDay = day;
      currentFd = fs.openSync(path.join(logDir, `app-${day}.log`), 'a', 0o644);
      try {
        curFileSize = fs.fstatSync(currentFd).size; // 续写已存在的当天文件：按真实大小起算
      } catch {
        curFileSize = 0;
      }
      pruneOldDays(); // 开新文件（启动/跨天）时顺手清超龄日志——文件个数不再无界（升级方案 4.8 收口）
    }
    fs.writeSync(currentFd, line);
    curFileSize += Buffer.byteLength(line);
    if (curFileSize > MAX_LOG_BYTES) rotateCurrent(); // 当天文件涨过上限 → 截断保留尾部，防刷爆磁盘
  } catch {
    // 落盘失败（磁盘满/权限/句柄失效）不抛——下次再试，必要时重开句柄。
    closeFd();
  }
}

/** 日志保留期：只留最近约 30 天的按天文件（单文件已有 3MB 瘦身，这里管住「文件个数」这头——
 *  2026-08-22 升级方案 4.8「日志无限累积」核验属实收口：单文件有界但按天文件只增不删）。
 *  尽力而为：任何失败都吞掉，绝不影响写日志主流程。 */
const KEEP_DAYS = 30;
function pruneOldDays(): void {
  if (!logDir) return;
  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - KEEP_DAYS);
    const cutoffKey = dayKey(cutoff);
    for (const name of fs.readdirSync(logDir)) {
      const m = /^app-(\d{4}-\d{2}-\d{2})\.log$/.exec(name);
      // 文件名里的日期串可直接字典序比较（YYYY-MM-DD 等长等序）；当天的绝不删。
      if (m && m[1] < cutoffKey) {
        try {
          fs.unlinkSync(path.join(logDir, name));
        } catch {
          /* 被占用/权限——跳过，下次再清 */
        }
      }
    }
  } catch {
    /* 清理失败绝不影响日志 */
  }
}

// 终端颜色 / 光标这类格式码（ESC [ … 结尾字母）：浏览器报错的「Call log」常带 \x1b[2m…\x1b[22m——只是字体效果、不含内容。
// eslint-disable-next-line no-control-regex
const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/**
 * 日志行里的控制字符换成看得见的 \xNN（2026-09-23 自检 A3：一条报错把对方回的一段压缩字节原样带进日志，
 * 当天日志夹进 NUL 等控制字符，整份被读文件工具当成二进制——AI 读不了、也搜不到自己的日志）。
 * 只换写法、不丢信息：制表、换行、回车照旧。
 * 完整的终端格式码整段去掉（2026-09-24 自检 v2·N12：换成 \x1b[2m 字样照样是一串看不懂的噪声）；不成形的孤立 ESC 仍换成 \x1b。
 */
export function visibleControls(text: string): string {
  return text.replace(ANSI_CSI, '').replace(CONTROL_CHARS, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

function emit(level: LogLevel, scope: string, msg: string, extra?: unknown): void {
  if (ORDER[level] < ORDER[MIN_LEVEL]) return;
  const ts = new Date().toISOString();
  const tail = extra !== undefined ? ' ' + redact(safeStringify(extra)) : '';
  const line = visibleControls(`${ts} [${level.toUpperCase()}] (${scope}) ${redact(msg)}${tail}`) + '\n';
  const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  emitting = true;
  try {
    stream.write(line);
  } finally {
    emitting = false;
  }
  appendToFile(line);
}

export interface Logger {
  debug(msg: string, extra?: unknown): void;
  info(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
  error(msg: string, extra?: unknown): void;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (m, e) => emit('debug', scope, m, e),
    info: (m, e) => emit('info', scope, m, e),
    warn: (m, e) => emit('warn', scope, m, e),
    error: (m, e) => emit('error', scope, m, e),
  };
}
