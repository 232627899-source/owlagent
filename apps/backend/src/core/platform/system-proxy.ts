/**
 * 读「系统设置里开着的代理」（2026-12-23 跨平台版）。
 *
 *  · Windows：注册表 Internet Settings。命令由 core/proxy.ts 起，这里只管看懂 reg query 的输出；
 *  · macOS：scutil --proxy（系统把当前生效的那张网卡的设置合并好了给出来，不必自己判断用的是哪张网卡）；
 *  · Linux：GNOME 一系读 gsettings，KDE 读 ~/.config/kioslaverc。环境变量由调用方先看过了。
 *
 * 只认能直接套用的 HTTP / HTTPS 代理。只开了 SOCKS、或用的是自动配置脚本时，**不当成没有代理**：
 * 在 unsupported 里说明是哪一种，设置页据此提示用户手填，免得海外模型连不上却找不到原因。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { systemRunner, type ToolRunner } from './run-tool.js';

export interface SystemProxyReading {
  /** 能直接用的代理地址（带 http://）；没有则为 null。 */
  proxy: string | null;
  /** 开着、但没法自动套用的那一种。 */
  unsupported?: 'socks' | 'pac';
}

const NONE: SystemProxyReading = { proxy: null };

/** 主机 + 端口拼成代理地址；缺一样就不算。IPv6 地址要加方括号。 */
function proxyUrl(host: string | undefined, port: string | number | undefined): string | null {
  const h = (host || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const p = Number(port);
  if (!h || !Number.isInteger(p) || p <= 0 || p > 65535) return null;
  return `http://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}:${p}`;
}

/**
 * reg query 输出里某一项的值；没有这一项、或者值是空的，都返回 null。
 * 只在本行里取：值是空的时候 reg 照样打出这一行，跨行去找会把下一项的名字当成它的值。
 */
export function regValue(out: string, name: string, type: 'REG_SZ' | 'REG_DWORD'): string | null {
  return new RegExp(`^[ \\t]*${name}[ \\t]+${type}[ \\t]*([^\\r\\n]*)`, 'im').exec(out)?.[1].trim() || null;
}

/** 解析 Windows 的 reg query Internet Settings。ProxyServer 有两种写法：一个地址，或「http=…;https=…;socks=…」。 */
export function parseRegProxy(out: string): SystemProxyReading {
  const server = (regValue(out, 'ProxyEnable', 'REG_DWORD') === '0x1' && regValue(out, 'ProxyServer', 'REG_SZ')) || '';
  const http = server.includes('=') ? /https?=([^;]+)/i.exec(server)?.[1].trim() : server;
  if (http && !/^socks\w*:\/\//i.test(http)) return { proxy: http.startsWith('http') ? http : `http://${http}` };
  if (/(?:^|;)\s*socks\w*(?:=|:\/\/)/i.test(server)) return { proxy: null, unsupported: 'socks' };
  return regValue(out, 'AutoConfigURL', 'REG_SZ') ? { proxy: null, unsupported: 'pac' } : NONE;
}

/** 解析 scutil --proxy。只看最外层那几个「键 : 值」，例外名单等嵌套内容不参与。 */
export function parseScutilProxy(out: string): SystemProxyReading {
  const kv = new Map<string, string>();
  for (const line of out.split('\n')) {
    const m = /^ {2}([A-Za-z]+) : (?!<)(.*)$/.exec(line.replace(/\r$/, ''));
    if (m) kv.set(m[1], m[2].trim());
  }
  const on = (k: string): boolean => kv.get(k) === '1';
  if (on('HTTPSEnable')) {
    const p = proxyUrl(kv.get('HTTPSProxy'), kv.get('HTTPSPort'));
    if (p) return { proxy: p };
  }
  if (on('HTTPEnable')) {
    const p = proxyUrl(kv.get('HTTPProxy'), kv.get('HTTPPort'));
    if (p) return { proxy: p };
  }
  if (on('ProxyAutoConfigEnable')) return { proxy: null, unsupported: 'pac' };
  if (on('SOCKSEnable')) return { proxy: null, unsupported: 'socks' };
  return NONE;
}

/** 解析 gsettings list-recursively org.gnome.system.proxy（一条命令拿全，不逐项起进程）。 */
export function parseGsettingsProxy(out: string): SystemProxyReading {
  const kv = new Map<string, string>();
  for (const line of out.split('\n')) {
    const m = /^org\.gnome\.system\.proxy(\.[a-z]+)? ([a-z-]+) (.*)$/.exec(line.trim());
    if (m) kv.set(`${(m[1] || '').slice(1)}/${m[2]}`, m[3].trim().replace(/^'(.*)'$/, '$1'));
  }
  const mode = kv.get('/mode');
  if (mode === 'auto') return { proxy: null, unsupported: 'pac' };
  if (mode !== 'manual') return NONE;
  const p = proxyUrl(kv.get('https/host'), kv.get('https/port')) || proxyUrl(kv.get('http/host'), kv.get('http/port'));
  if (p) return { proxy: p };
  return proxyUrl(kv.get('socks/host'), kv.get('socks/port')) ? { proxy: null, unsupported: 'socks' } : NONE;
}

/** 解析 KDE 的 kioslaverc。地址有两种写法：「http://主机 端口」（旧）和「http://主机:端口」。 */
export function parseKioslaverc(text: string): SystemProxyReading {
  const kv = new Map<string, string>();
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      section = head[1];
      continue;
    }
    const m = section === 'Proxy Settings' ? /^([A-Za-z ]+?)(?:\[\$[a-z]+\])?=(.*)$/.exec(line) : null;
    if (m) kv.set(m[1], m[2].trim());
  }
  const type = kv.get('ProxyType');
  if (type === '2' || type === '3') return { proxy: null, unsupported: 'pac' };
  if (type !== '1') return NONE; // 0＝不用代理；4＝照环境变量（调用方已先看过环境变量）
  const one = (v: string | undefined): string | null => {
    const m = /^(?:[a-z0-9]+:\/\/)?(\[[^\]]+\]|[^\s:/]+)(?:\s+|:)(\d+)\/?$/i.exec(v || '');
    return m ? proxyUrl(m[1], m[2]) : null;
  };
  const p = one(kv.get('httpsProxy')) || one(kv.get('httpProxy'));
  if (p) return { proxy: p };
  return one(kv.get('socksProxy')) ? { proxy: null, unsupported: 'socks' } : NONE;
}

/** 这台 Linux 是不是 KDE 桌面（决定先看哪一份设置：两份都在时，用着的那个桌面说了算）。 */
export function isKdeDesktop(env: NodeJS.ProcessEnv = process.env): boolean {
  return /(^|:)kde(:|$)/i.test(env.XDG_CURRENT_DESKTOP || '') || env.KDE_FULL_SESSION === 'true';
}

function readKde(env: NodeJS.ProcessEnv): SystemProxyReading {
  try {
    const dir = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
    return parseKioslaverc(fs.readFileSync(path.join(dir, 'kioslaverc'), 'utf8'));
  } catch {
    return NONE;
  }
}

/** 该系统要起的那条命令；null＝没有可查的（不起进程）。 */
function command(platform: NodeJS.Platform): { file: string; args: string[]; parse: (out: string) => SystemProxyReading } | null {
  if (platform === 'darwin') return { file: '/usr/sbin/scutil', args: ['--proxy'], parse: parseScutilProxy };
  if (platform === 'linux') return { file: 'gsettings', args: ['list-recursively', 'org.gnome.system.proxy'], parse: parseGsettingsProxy };
  return null;
}

/** 首次读要同步等结果，总共不许超过这么久（占着主线程）。 */
const READ_TIMEOUT_MS = 2_000;

export interface ReadDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runner?: ToolRunner;
}

/** 起进程之前就能定下来的结果；undefined＝要去问系统。 */
function shortcut(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): SystemProxyReading | undefined {
  if (platform !== 'linux') return undefined;
  if (isKdeDesktop(env)) return readKde(env);
  // 看不出是哪种桌面（自启的后台服务常常没有这个变量）：KDE 那份里真开着代理就用它，否则去问 gsettings
  const kde = env.XDG_CURRENT_DESKTOP ? NONE : readKde(env);
  return kde.proxy ? kde : undefined;
}

export function readPosixSystemProxySync(deps: ReadDeps = {}): SystemProxyReading {
  const platform = deps.platform ?? process.platform;
  const known = shortcut(platform, deps.env ?? process.env);
  if (known) return known;
  const cmd = command(platform);
  if (!cmd) return NONE;
  const r = (deps.runner ?? systemRunner).runSync(cmd.file, cmd.args, { timeoutMs: READ_TIMEOUT_MS });
  return r.code === 0 ? cmd.parse(r.stdout) : NONE;
}

export async function readPosixSystemProxy(deps: ReadDeps = {}): Promise<SystemProxyReading> {
  const platform = deps.platform ?? process.platform;
  const known = shortcut(platform, deps.env ?? process.env);
  if (known) return known;
  const cmd = command(platform);
  if (!cmd) return NONE;
  const r = await (deps.runner ?? systemRunner).run(cmd.file, cmd.args, { timeoutMs: READ_TIMEOUT_MS });
  return r.code === 0 ? cmd.parse(r.stdout) : NONE;
}
