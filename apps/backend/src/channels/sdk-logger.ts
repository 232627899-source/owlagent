import { createLogger } from '../core/logger.js';

/** 通道组件（官方 SDK）要的日志接口形状：五个级别、参数任意。 */
export interface SdkLogger {
  error: (...msg: unknown[]) => void;
  warn: (...msg: unknown[]) => void;
  info: (...msg: unknown[]) => void;
  debug: (...msg: unknown[]) => void;
  trace: (...msg: unknown[]) => void;
}

/** 报错对象（含网络库那种带请求配置的）只留这几样：名字 / 原因 / 代码 / 状态 / 地址。 */
function errText(e: Record<string, unknown>): string {
  const cfg = (e.config && typeof e.config === 'object' ? e.config : {}) as Record<string, unknown>;
  const res = (e.response && typeof e.response === 'object' ? e.response : {}) as Record<string, unknown>;
  const url = typeof cfg.url === 'string' ? cfg.url.split('?')[0] : '';
  const status = e.status ?? res.status;
  return [String(e.name || 'Error') + ': ' + String(e.message || ''), e.code ? `code=${String(e.code)}` : '', status ? `status=${String(status)}` : '', url ? `url=${url}` : '']
    .filter(Boolean)
    .join(' ');
}

const looksError = (v: unknown): v is Record<string, unknown> =>
  v instanceof Error || (!!v && typeof v === 'object' && ('isAxiosError' in v || ('message' in v && 'stack' in v)));

/**
 * 组件交来的参数压成一行（2026-09-27 自检深挖：飞书组件把报错包在数组里交来，原先整个 JSON.stringify——网络库报错对象的
 * toJSON 会带上请求体与请求头，应用密钥就这样进了日志）。数组逐项展开，报错对象只取 errText 那几样，其余照旧序列化，
 * 但请求配置 / 请求头 / 请求与响应对象一律不进。
 */
function part(m: unknown, depth = 0): string {
  if (typeof m === 'string') return m;
  if (looksError(m)) return errText(m);
  if (Array.isArray(m) && depth < 3) return m.map((x) => part(x, depth + 1)).join(' ');
  try {
    return JSON.stringify(m, (k, v: unknown) => (['config', 'headers', 'request', 'response', '_header'].includes(k) ? undefined : looksError(v) && k ? errText(v) : v));
  } catch {
    return String(m);
  }
}

function flat(msg: unknown[]): string {
  return msg
    .map((m) => part(m))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

/**
 * 通道组件自带的日志改走统一日志器（2026-09-27 本机自检 F-22）。
 *
 * 为什么：飞书官方组件默认直接往控制台打「[error]: [ '[ws]', 'write EPROTO …' ]」这样的多行——没有时间、没有模块名，
 * 断网 / 代理干扰时它每次重连都报一遍，启动输出里堆了三千多段，排查时既对不上时间、也看不出是谁报的。
 * 现在：一行、带时间和模块名、进当天日志；同一句话（错误码 / 数字不同也算同一句）10 分钟内只记一次，
 * 被合并的次数随下一条如实带出。组件自己的 error 记成警告——它会自己重连，真断了由通道状态与告警负责说。
 * debug / trace 不记（它们只在排查组件本身时有用，默认本就关着）。
 */
export function sdkLogger(scope: string, opts: { windowMs?: number; now?: () => number } = {}): SdkLogger {
  const log = createLogger(scope);
  const windowMs = opts.windowMs ?? 10 * 60_000;
  const now = opts.now ?? Date.now;
  const seen = new Map<string, { at: number; skipped: number }>();
  const emit = (level: 'warn' | 'info', msg: unknown[]): void => {
    try {
      const text = flat(msg);
      if (!text) return;
      const key = level + ':' + text.replace(/\b[0-9A-Fa-f]{6,}\b/g, '#').replace(/\d+/g, '#');
      const t = now();
      const st = seen.get(key);
      if (st && t - st.at < windowMs) {
        st.skipped += 1;
        return;
      }
      const merged = st?.skipped ? `（前 ${Math.round(windowMs / 60_000)} 分钟里同样的又出现 ${st.skipped} 次，已合并）` : '';
      seen.delete(key);
      seen.set(key, { at: t, skipped: 0 });
      if (seen.size > 200) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      log[level](`通道组件：${text}${merged}`);
    } catch {
      /* 记日志出岔子绝不连累通道 */
    }
  };
  return {
    error: (...m) => emit('warn', m),
    warn: (...m) => emit('warn', m),
    info: (...m) => emit('info', m),
    debug: () => {},
    trace: () => {},
  };
}
