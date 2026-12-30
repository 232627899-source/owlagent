import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ProxyAgent, RequestInit, Response } from 'undici';
import { undici } from './undici.js';
import { outboundFetch, type OutboundFetchOptions } from './outbound.js';
import { createLogger, redact } from './logger.js';
import { writeJsonAtomic } from './safe-store.js'; // T108：代理配置改走原子写 + 0o600
import { activeVault } from './vault.js'; // T108：带账号口令的代理经保险库加密落盘
import * as alerts from './alerts.js'; // T108：代理配置解不开要亮给人看（只落日志没人看得见）
import { parseRegProxy, readPosixSystemProxy, readPosixSystemProxySync, type SystemProxyReading } from './platform/system-proxy.js'; // 三个系统的系统代理

const log = createLogger('proxy');

/** 代理串里带没带账号口令（`scheme://user:pass@host`）——带了才需要进保险库，纯 host:port 明文照旧。 */
function hasUserinfo(v: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/@]*@/i.test(v);
}

// —— 界面可配代理（2026-09-01·云服务器真机「海外官网/海外模型在没代理的服务器上不可达」）：——
//   管理员在「使用体验 → 网络代理」里填一个代理地址即可，**优先级最高**（界面设置 → 环境变量 → 注册表）。
//   与「公开模式不自动继承系统代理」不冲突：那是**自动继承**的禁区，而这里是管理员**显式**配的（显式意图，云桌面都生效）。
let uiProxy: string | null = null;
let proxyConfigFile = '';

/** bootstrap 启动时调用一次：加载管理员在界面里配的代理（数据根下 proxy-config.json）。 */
export function initProxyConfig(appDataRoot: string): void {
  proxyConfigFile = path.join(appDataRoot, 'proxy-config.json');
  let migrate = false;
  try {
    const j = JSON.parse(fs.readFileSync(proxyConfigFile, 'utf8')) as { proxy?: string; proxyEncrypted?: string };
    if (j.proxyEncrypted) {
      const v = activeVault();
      try {
        uiProxy = (v ? v.decrypt(j.proxyEncrypted) : '').trim() || null;
      } catch {
        // 解不开就当没配（**不改写文件**：主钥日后从 .vault-key.bak 恢复还能用回来），如实记一句。
        // 只落日志没人看得见——海外模型会突然全不可达而管理员毫不知情，所以同步进告警总线。
        uiProxy = null;
        const why = '界面配置的代理解不开（主密钥可能已更换或损坏）——海外模型与海外网页这一轮走不了代理，请到「使用体验 → 网络代理」重填一次';
        log.warn(why);
        alerts.raise('proxy:config', 'warn', `⚠️ ${why}`, { fp: 'undecryptable' });
      }
    } else {
      uiProxy = (j.proxy || '').trim() || null;
      migrate = !!uiProxy && hasUserinfo(uiProxy); // 老版本落的明文里带账号口令 → 迁一次
    }
  } catch {
    uiProxy = null;
  }
  if (migrate) { saveProxyFile(); log.info('带账号口令的代理配置已迁入密钥保险库（原明文已覆盖）'); }
  // ★T108：日志里绝不出现 user:pass（emit 也会 redact 一道，这里显式再去一次，双保险）
  if (uiProxy) log.info(`界面配置的代理已生效：${redact(uiProxy)}（仅海外大模型与网页海外站走它，国产/本地直连）`);
}

/** 落盘代理设置：带账号口令的经保险库加密，纯 host:port 明文照旧（可读性优先、也没有凭据可泄）。 */
function saveProxyFile(): void {
  try {
    if (!proxyConfigFile) return;
    fs.mkdirSync(path.dirname(proxyConfigFile), { recursive: true });
    const v = activeVault();
    const body = uiProxy && hasUserinfo(uiProxy) && v
      ? { proxyEncrypted: v.encrypt(uiProxy) }
      : { proxy: uiProxy };
    // 拿不到保险库（单测直调、未经 bootstrap）就退回明文形态并如实记一句——
    // 绝不因为拿不到保险库就把「设置能存住」这条能力丢掉，但也绝不闷声把凭据写成明文。
    if (uiProxy && hasUserinfo(uiProxy) && !v) log.warn('保险库未就位，带账号口令的代理本次按明文落盘（正常启动路径不会走到这里）');
    writeJsonAtomic(proxyConfigFile, body, { secret: true });
  } catch { /* 落盘失败不炸（设置仍在内存生效） */ }
}

/** 界面里配的代理（空＝未配）。 */
export function getUiProxy(): string | null {
  return uiProxy;
}

/**
 * 盘上的代理配置是否已不是运行中这一份（一键恢复 / 交接包把别的机器的 proxy-config.json 换进来时为 true）。
 * 读法与 initProxyConfig 逐条同口径（读不到 / 坏文件 / 解不开都按「没配」算），「一致」就等于「重启后还是这一份」。
 * 只读比对、永不抛、绝不改内存态——运行中的出海设置不当场切换（VPN 连着时这里存的是回环口，硬切会掐断正在用的通道）。
 */
export function proxyConfigDiffersOnDisk(): boolean {
  if (!proxyConfigFile) return false;
  let onDisk: string | null = null;
  try {
    const j = JSON.parse(fs.readFileSync(proxyConfigFile, 'utf8')) as { proxy?: string; proxyEncrypted?: string };
    if (j.proxyEncrypted) {
      try {
        onDisk = (activeVault()?.decrypt(j.proxyEncrypted) ?? '').trim() || null;
      } catch {
        onDisk = null;
      }
    } else {
      onDisk = (j.proxy || '').trim() || null;
    }
  } catch {
    onDisk = null;
  }
  return onDisk !== uiProxy;
}

/** ★T143 代理变更钩子（调用方注入）：代理/VPN 一连上就立刻通知一次，让此前够不着海外而没做成的事当场补上。 */
let proxyChangedHook: ((proxy: string | null) => void) | null = null;
export function setProxyChangedHook(cb: ((proxy: string | null) => void) | null): void {
  proxyChangedHook = cb;
}
/** 系统代理后来才出现时触发钩子（带着新发现的代理串）。 */
function notifyProxyFound(proxy: string): void {
  try {
    proxyChangedHook?.(proxy);
  } catch {
    /* 钩子异常绝不影响取代理 */
  }
}

/**
 * 开机等系统代理就绪（2026-09-27 第三份本机自检 F-13）：后端常比代理软件先起来——第一下直连海外被拒（HTTP 403）、
 * 还曾被当成「请重新登录」。已有代理 / 云端（不认系统代理）→ 立刻返回；否则每 stepMs 重读一次，
 * 最多等 maxMs，等到了、等不到都照常往下走（没开代理的机器本来就直连）。read 只供测试替换。
 */
export async function waitForSystemProxy(maxMs: number, stepMs = 1500, read: () => string | null = rereadSystemProxy): Promise<string | null> {
  const end = Date.now() + Math.max(0, maxMs);
  for (;;) {
    const p = read();
    if (p || process.env.OWLAGENT_PUBLIC_MODE === '1' || Date.now() >= end) return p;
    await new Promise<void>((r) => {
      setTimeout(r, stepMs);
    });
  }
}

/** 不等 15 秒缓存到期、马上重读一次系统代理（「原先没有、现在有了」照样触发钩子）。 */
export function rereadSystemProxy(): string | null {
  resolvedAt = 0;
  return getSystemProxy();
}

/** 显式触发一次（供 VPN 重连同一个桥口时补触发——那种情形代理字符串没变、setUiProxy 不会自行触发）。 */
export function notifyProxyChanged(): void {
  try {
    proxyChangedHook?.(uiProxy);
  } catch {
    /* 钩子异常绝不影响代理设置主流程 */
  }
}

/** 管理员在界面里保存代理设置（空串＝清除）。返回规整后的值（无协议头自动补 http://）。 */
export function setUiProxy(raw: string): string | null {
  const prev = uiProxy;
  let v = (raw || '').trim();
  if (v && !/^https?:\/\//i.test(v)) v = `http://${v}`;
  uiProxy = v || null;
  saveProxyFile();
  resolved = undefined; // 让 getSystemProxy 立刻重取（不必等 15s TTL）
  if (uiProxy && uiProxy !== prev) notifyProxyChanged(); // 只在「配上/换成新代理」时触发；清空代理不触发（那不是「通了」）
  return uiProxy;
}

/**
 * 当前生效代理的来源（给界面展示用）。source 的 'registry' 是沿用的老名字，意思是「系统设置里的代理」，三个系统都用它。
 * unsupported＝系统里开着代理、但那一种没法自动套用，界面据此提示手填。
 */
export function proxyStatus(): { ui: string | null; effective: string | null; source: 'ui' | 'env' | 'registry' | 'none'; unsupported?: 'socks' | 'pac' } {
  const eff = getSystemProxy();
  const source = uiProxy ? 'ui' : eff ? ((process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) ? 'env' : 'registry') : 'none';
  return { ui: uiProxy, effective: eff, source: source as 'ui' | 'env' | 'registry' | 'none', ...(!eff && unsupported ? { unsupported } : {}) };
}


/**
 * 必须走代理（VPN）的**海外大模型**域名（白名单）：只有这几家海外大模型走系统代理，
 * 其余所有国产/本地大模型一律直连——用户 2026-06-30 明令「除这几家海外大模型外，
 * 其他国内大模型都不要走 VPN 代理」（血泪第 3、4 条）。
 *
 * 白名单制（与从前的黑名单相反）：新接任何国产模型默认直连、不必维护名单，从根上杜绝
 * "系统残留了个已关 VPN 的代理 → 国产模型(DeepSeek 等)被误导走代理而超时"（真机故障）。
 * 严格按域名后缀匹配（host===d 或 host 以 .d 结尾），绝不子串包含。
 * 后端这条服务于：模型探测(models/routes)。
 * 与引擎 net.py 的 PROXY_DOMAINS 保持一致。
 */
const PROXY_DOMAINS = [
  'openai.com', // OpenAI API
  'anthropic.com', // Anthropic API（api.anthropic.com）
];

let resolved: string | null | undefined; // undefined=未解析
let resolvedAt = 0;
let regRefreshing = false;
let unsupported: SystemProxyReading['unsupported']; // 系统里开着、但没法自动套用的那种代理
// 每 15 秒重新探测一次系统代理：用户中途开/关代理（VPN）后能自动跟随，
// 不必重启后端（血泪：曾因启动时代理没开、缓存了“无代理”导致海外接口一直超时）。
const PROXY_TTL_MS = 15_000;
const WIN_INET_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

function applyResolvedProxy(next: string | null, now = Date.now()): string | null {
  const prev = resolved;
  resolved = next;
  resolvedAt = now;
  if (resolved && resolved !== prev) {
    log.info(`已发现系统代理：${resolved}（仅海外大模型走它，其余国产/本地一律直连）`);
    if (prev === null) notifyProxyFound(resolved);
  } else if (!resolved && prev) {
    log.info('系统代理已关闭，海外大模型将直连（可能连不上需重开代理）');
  }
  return resolved;
}

/** 记下「开着但套不上」的那种代理；同一种只在日志里说一次。返回能直接用的那个。 */
function takeReading(r: SystemProxyReading): string | null {
  if (r.unsupported && r.unsupported !== unsupported) {
    log.warn(`系统里开着的是${r.unsupported === 'socks' ? ' SOCKS 代理' : '自动配置脚本（PAC）'}，没法自动套用——海外大模型要走代理的话，请在「使用体验 → 网络代理」里手填一个 HTTP 代理地址`);
  }
  unsupported = r.unsupported;
  return r.proxy;
}

function refreshSystemProxyAsync(): void {
  if (regRefreshing) return;
  regRefreshing = true;
  if (process.platform !== 'win32') {
    void readPosixSystemProxy().catch((): SystemProxyReading => ({ proxy: null })).then((r) => {
      regRefreshing = false;
      const next = takeReading(r);
      if (uiProxy || readEnvProxy() || process.env.OWLAGENT_PUBLIC_MODE === '1') return; // 同下：以更高优先级源为准
      applyResolvedProxy(next, Date.now());
    });
    return;
  }
  execFile('reg', ['query', WIN_INET_KEY], { encoding: 'utf-8', windowsHide: true, timeout: 3000 }, (err, stdout) => {
    regRefreshing = false;
    const next = takeReading(err ? { proxy: null } : parseRegProxy(String(stdout || '')));
    // 异步刷新期间若管理员配了界面代理、设了环境变量或切入公开模式，以更高优先级源为准
    if (uiProxy || readEnvProxy() || process.env.OWLAGENT_PUBLIC_MODE === '1') return;
    applyResolvedProxy(next, Date.now());
  });
}

function readEnvProxy(): string | null {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    null
  );
}

/**
 * 解析系统代理（血泪第 1、2 条）：
 * - 界面配置与环境变量零进程开销即时返回；
 * - 桌面 Windows 首次直接调 reg.exe（省去 cmd.exe 外壳），后续每 15 秒改为后台异步刷新，绝不阻塞 HTTP/SSE 事件循环；
 * - macOS / Linux 同一套节奏，只是问的命令不同（core/platform/system-proxy.ts）；
 * - 服务器/公开模式不自动套系统代理（仅认显式 env 或界面配置）。
 */
export function getSystemProxy(): string | null {
  if (uiProxy) return applyResolvedProxy(uiProxy);
  const env = readEnvProxy();
  if (env) return applyResolvedProxy(env);
  if (process.env.OWLAGENT_PUBLIC_MODE === '1') return applyResolvedProxy(null);

  const now = Date.now();
  if (resolved !== undefined) {
    if (now - resolvedAt >= PROXY_TTL_MS) {
      resolvedAt = now;
      refreshSystemProxyAsync();
    }
    return resolved;
  }
  return applyResolvedProxy(readProxySync(), now);
}

function readProxySync(): string | null {
  if (uiProxy) return uiProxy;
  const env = readEnvProxy();
  if (env) return env;
  if (process.env.OWLAGENT_PUBLIC_MODE === '1') return null;

  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', WIN_INET_KEY], {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 3000,
      });
      return takeReading(parseRegProxy(out));
    } catch {
      return null;
    }
  }
  return takeReading(readPosixSystemProxySync());
}

/**
 * 是否「海外大模型」域名（白名单内）——是则走代理，否则直连。
 * 严格域名后缀匹配（host 等于某域名、或为其子域），绝不子串包含——
 * 免得 "openai.com.evil.cn" 之类被误判要代理。解析不了按"非海外"处理（→直连，最保守）。
 */
export function shouldProxy(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return PROXY_DOMAINS.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false; // 解析不了就直连，最保守（绝不把认不出的 URL 误塞进代理）
  }
}

let agent: ProxyAgent | undefined;
let agentUrl: string | null = null;
function dispatcherFor(url: string): ProxyAgent | undefined {
  if (!shouldProxy(url)) return undefined; // 非白名单（含所有国产/本地模型）→ 一律直连
  const proxy = getSystemProxy();
  if (!proxy) return undefined;
  if (agentUrl !== proxy) {
    const { ProxyAgent } = undici();
    agent = new ProxyAgent(proxy);
    agentUrl = proxy;
  }
  return agent;
}

/**
 * 智能 fetch：仅**海外大模型**白名单域名走系统代理，其余（含所有国产/本地模型）一律直连
 * （用户 2026-06-30 明令；血泪第 1、3、4 条）。
 * 关键：用 undici 自带的 fetch + ProxyAgent（同一个包），
 * 否则把 npm undici 的派发器塞进 Node 内置 undici 的 fetch 会签名不匹配
 * （UND_ERR_INVALID_ARG: invalid onRequestStart method），代理直接连不上。
 */
export async function smartFetch(
  url: string,
  init: RequestInit = {},
  options: OutboundFetchOptions = {},
): Promise<Response> {
  const dispatcher = dispatcherFor(url);
  const { proxyDispatcher: _callerProxy, ...policy } = options;
  return outboundFetch(url, init, { ...policy, ...(dispatcher ? { proxyDispatcher: dispatcher } : {}) });
}

/**
 * 引擎每轮 `_env` 的统一构造（2026-10-18 架构审查 A1 第二刀）。
 *
 * 原先三处各写一遍 `proxy ? { OWLAGENT_PROXY: proxy } : {}`：
 *   · `core/engine-run.ts`（常驻工位·chat）· `core/engine-voice.ts`（翻译长工）· `chat/jobs.ts`（网页对话，另带 FS 根）。
 * 三份必须永远同口径——多一处手写就多一处漏改。
 *
 * ★铁律（这三个工位都是全局共用、跨用户轮转）：_env 里只许带全机唯一的代理；
 *   OWLAGENT_FS_ROOT 这类按用户/按对话的键只能由 jobs 显式传进来（它用的是每轮一次的子进程，不是共享工位）。
 */
export function engineEnv(extra: Record<string, string> = {}, proxy: string | null = getSystemProxy()): Record<string, string> {
  return { ...extra, ...(proxy ? { OWLAGENT_PROXY: proxy } : {}) };
}
