/**
 * 系统体检·报错归类（2026-09-27·自检提示词第二版）：把最近几天运行日志里的警告 / 错误按「模块 + 句式」归并计数，
 * 数字、编号、路径、网址、「」里的具体名字都换成占位，同一种毛病归成一类；按「最近三天出现次数 × 级别」排先后。
 * 用户说不用管的两类（网络 / 代理 / 证书 / 连接，外部聊天通道掉线重连）和时区类单独计数、不展开——
 * 数给出来是为了说明「没漏看」，不是要报。只读、不改任何文件；摘录一律打码（redact.ts）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { maskForCheckup } from './redact.js';

export interface LogSignature {
  module: string;
  level: 'WARN' | 'ERROR';
  sig: string;
  total: number;
  perDay: Record<string, number>;
  lastAt: string;
  example: string;
}

export interface LogSummary {
  days: string[];
  files: string[];
  scanned: number;
  signatures: LogSignature[];
  ignored: { network: number; channel: number; timezone: number };
}

const LINE = /^(\S+)\s+\[(WARN|ERROR)\]\s+\(([^)]+)\)\s+(.*)$/;
/** 网络 / 代理 / 证书 / 连接类（用户 2026-09-24、09-25：不用管）。只看报错句式，不看模块。 */
export const NETWORK_RE =
  /ECONNRESET|ETIMEDOUT|EPROTO|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|EHOSTUNREACH|socket hang up|fetch failed|ERR_SSL|\bSSL\b|\bTLS\b|certificate|证书|代理|proxy|\bTUN\b|虚拟网卡|网络不通|连不上|network error|getaddrinfo|UND_ERR_|unsupported_country/i;
/** 外部聊天通道掉线 / 重连（用户 2026-09-21：连不上的通道先不管）：通道模块里说连接的那几种。 */
const CHANNEL_MOD_RE = /(^|[-_])(gw|gateway)$|wechat|wecom|dingtalk|feishu|lark/i;
const CHANNEL_MSG_RE = /断线|重连|连接|掉线|心跳|getUpdates|长连接|websocket|\bws\b|reconnect|disconnect/i;
const TIMEZONE_RE = /时区|北京时间|timezone|time zone/i;
/** 提醒走聊天通道没送成 / 各通道都不可达排进补发队列：通道连不上的连带结果（与通道掉线同一类）。 */
const CHANNEL_DELIVERY_RE = /告警走(?:企业微信|个人微信|微信|飞书|钉钉)没送成|各通道都不可达|补发队列|没有已连接的(?:个人微信|企业微信|飞书|钉钉)通道/;

/** 句式归一：同一种毛病的不同次出现归成同一类。 */
export function normalizeLogMessage(msg: string): string {
  return String(msg || '')
    .replace(/https?:\/\/\S+/g, '<网址>')
    .replace(/[A-Za-z]:[\\/][^\s，。；、"'）)」]+/g, '<路径>')
    // macOS / Linux 的路径里常有中文和空格（Application Support），只认这几个开头，免得把「读/写」当成路径
    .replace(/(?<![\w>])\/(?:Users|Volumes|Library|Applications|private|home|media|mnt|opt|srv|root|tmp|var|usr|etc|snap)\/(?:Application Support|[^\s，。；、"'）)」\]])+/g, '<路径>')
    .replace(/(?:\/[\w.-]+){2,}/g, '<路径>')
    .replace(/\b[0-9a-f]{8,}(?:-[0-9a-f]{4,}){0,4}\b/gi, '<编号>')
    .replace(/「[^」]{0,80}」/g, '「…」')
    .replace(/"[^"]{0,80}"/g, '"…"')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

/** 这一行按约定不用报：返回类别，否则 null。 */
export function ignoredKind(module: string, msg: string): 'network' | 'channel' | 'timezone' | null {
  if (TIMEZONE_RE.test(msg)) return 'timezone';
  if (/(^|[:\-_])net([:\-_]|$)/i.test(module)) return 'network'; // 提醒的键名自带「-net」＝网络类（如海外通道连不上）
  if (CHANNEL_MOD_RE.test(module) && (CHANNEL_MSG_RE.test(msg) || NETWORK_RE.test(msg))) return 'channel';
  if (CHANNEL_DELIVERY_RE.test(msg)) return 'channel';
  if (NETWORK_RE.test(msg)) return 'network';
  return null;
}

/** 本地日期「YYYY-MM-DD」（日志文件按本地日期分天，与 core/logger 同口径）。 */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function summarizeLogs(logDir: string, days = 3, now = new Date(), top = 15): LogSummary {
  const want: string[] = [];
  for (let i = 0; i < Math.max(1, Math.min(days, 14)); i++) {
    const day = new Date(now);
    day.setDate(day.getDate() - i);
    want.push(dayKey(day));
  }
  const out: LogSummary = { days: want, files: [], scanned: 0, signatures: [], ignored: { network: 0, channel: 0, timezone: 0 } };
  const map = new Map<string, LogSignature>();
  for (const day of want) {
    const f = path.join(logDir, `app-${day}.log`);
    let raw = '';
    try {
      raw = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    out.files.push(path.basename(f));
    for (const line of raw.split(/\r?\n/)) {
      const m = LINE.exec(line);
      if (!m) continue;
      out.scanned += 1;
      const [, at, level, module, msg] = m;
      const ign = ignoredKind(module, msg);
      if (ign) {
        out.ignored[ign] += 1;
        continue;
      }
      const sig = normalizeLogMessage(msg);
      const key = `${level}|${module}|${sig}`;
      let s = map.get(key);
      if (!s) {
        s = { module, level: level as 'WARN' | 'ERROR', sig, total: 0, perDay: {}, lastAt: at, example: '' };
        map.set(key, s);
      }
      s.total += 1;
      s.perDay[day] = (s.perDay[day] || 0) + 1;
      if (at >= s.lastAt) {
        s.lastAt = at;
        s.example = maskForCheckup(msg, 220);
      }
    }
  }
  const recent = new Set(want.slice(0, 3));
  const weight = (s: LogSignature): number =>
    Object.entries(s.perDay).reduce((n, [d, c]) => n + (recent.has(d) ? c : 0), 0) * (s.level === 'ERROR' ? 3 : 1);
  out.signatures = [...map.values()].sort((a, b) => weight(b) - weight(a) || (a.lastAt < b.lastAt ? 1 : -1)).slice(0, top);
  return out;
}
