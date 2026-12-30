import dns from 'node:dns';
import tls from 'node:tls';

/**
 * 网络自检（2026-09-20 真机断案）：判「连不上到底是谁的锅」。
 *
 * 起因：用户这台电脑上，微信 / 企业微信 / 飞书通道连着好几天收不到消息。产品那时只能说「多半是代理软件」——
 * 这次真把各条路都试了一遍才定的案：本机把这些域名解析成 198.18.x.x 的替身地址；**直连真实 IP 也一样坏**；
 * 从本机那个代理端口走 CONNECT 隧道**还是坏**（隧道建起来了，回来的字节却不是加密数据）；
 * 而同一时刻另外几家（钉钉、几家大模型）好好的。结论因此是确定的：**这台电脑上有软件在拦其中几个目标**，
 * 产品这一侧绕不过去，只能如实说清楚、把该改哪儿讲明白。
 *
 * 所以这个模块要做的不是「猜」，而是把那一晚的排查动作固化下来，任何时候都能一键重跑：
 *  · 域名解析成了什么（是不是替身地址）；
 *  · TLS 握手成不成、不成是哪一种（回来的不是加密数据 / 连不上 / 超时 / 证书对不上）；
 *  · **对照组**：同一时刻别的目标通不通——这一条是「不是断网」的铁证，缺了它只能说「多半」。
 *
 * 口径：只对**写死的几个目标**发握手，不接受任何外部传进来的地址（没有任何被当枪使的余地）；
 * 只握手、不发任何数据；全程永不抛（自检失败就是「没测成」，绝不连累调用方）。
 */

/**
 * 最近一次网络自检认出来的替身地址段（「a.b」，即 /16）——各家加速 / 代理软件的段不一样
 * （2026-09-25 本机实测：钉钉、百度、谷歌、企微、飞书全被解析成 198.20.0.x，不在下面那个标准段里，
 * 自检与通道断线提醒因此认不出是代理软件接管、只能说一句笼统的「没连上」）。由 runNetCheck 每跑一次重新认定。
 */
const learnedFakePrefixes = new Set<string>();

/** 替身地址：198.18.0.0/15（加速 / 代理软件「虚拟网卡（TUN）· 假 IP」模式的标准段），或最近一次自检认出来的段。 */
export function isFakeIp(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(String(ip || '').trim());
  if (!m) return false;
  return (m[1] === '198' && (m[2] === '18' || m[2] === '19')) || learnedFakePrefixes.has(`${m[1]}.${m[2]}`);
}

/**
 * 从一次自检的解析结果里认出替身地址段（纯函数）：至少三个域名、分属至少两家互不相干的公司，却被解析进同一个 /16——
 * 真实网络里不会这样（腾讯、阿里、字节的服务器不会挤在同一个 /16），只能是本机的加速 / 代理软件在统一发替身地址。
 * 只用于「说清是谁的锅」的诊断，不放行任何东西（安全闸不看它）。
 */
export function sharedFakePrefixes(probes: ReadonlyArray<Pick<HostProbe, 'host' | 'ips'>>): string[] {
  const byPrefix = new Map<string, Set<string>>();
  for (const p of probes) {
    for (const ip of p.ips || []) {
      const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(String(ip || '').trim());
      if (!m) continue;
      const k = `${m[1]}.${m[2]}`;
      if (!byPrefix.has(k)) byPrefix.set(k, new Set());
      byPrefix.get(k)!.add(p.host);
    }
  }
  const org = (h: string): string => h.split('.').slice(-2).join('.');
  return [...byPrefix].filter(([, hosts]) => hosts.size >= 3 && new Set([...hosts].map(org)).size >= 2).map(([k]) => k);
}

/** 一个目标的结论。 */
export type ProbeVerdict = 'ok' | 'garbled' | 'refused' | 'timeout' | 'cert' | 'dns-fail' | 'error';

export interface HostProbe {
  host: string;
  /** 给人看的名字（「企业微信」这种）。 */
  label: string;
  /** 对照组？（不是通道，只为证明「不是断网」） */
  control: boolean;
  ips: string[];
  fakeIp: boolean;
  verdict: ProbeVerdict;
  /** 出错原文（截断）；成功时是证书上的名字。 */
  detail: string;
  ms: number;
}

export interface NetTarget {
  host: string;
  label: string;
  control?: boolean;
}

/**
 * 自检目标：四个通道的服务器 + 一个对照。**只有这张表**，外部传不进来。
 * 对照组选一个国内随处可达的门户：它要是也连不上，就不是「针对通道」而是整台机器被拦/断网。
 */
export const NET_TARGETS: readonly NetTarget[] = [
  { host: 'ilinkai.weixin.qq.com', label: '微信' },
  { host: 'openws.work.weixin.qq.com', label: '企业微信' },
  { host: 'api.dingtalk.com', label: '钉钉' },
  { host: 'open.feishu.cn', label: '飞书' },
  { host: 'www.qq.com', label: '对照的常用网站', control: true },
];

/** 把 TLS / 连接的出错信息归成一类（纯函数·好测）。 */
export function classifyError(msg: string): ProbeVerdict {
  const m = String(msg || '');
  // 回来的不是加密数据——被中间的软件接管却没接好时最典型的一种（真机上就是这一种）
  if (/packet length too long|wrong version number|unsupported protocol|record layer failure|EPROTO|SSL routines/i.test(m)) return 'garbled';
  if (/ECONNREFUSED/i.test(m)) return 'refused';
  if (/timeout|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(m)) return 'timeout';
  if (/certificate|CERT_|self[- ]signed|ALT_NAME|DEPTH_ZERO/i.test(m)) return 'cert';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) return 'dns-fail';
  return 'error';
}

/** 一句人话：这个目标怎么了。 */
export function verdictText(v: ProbeVerdict): string {
  switch (v) {
    case 'ok': return '通';
    case 'garbled': return '连接被接管了（回来的不是正常加密数据）';
    case 'refused': return '连不上（对方或中间软件拒绝）';
    case 'timeout': return '超时没反应';
    case 'cert': return '证书对不上（多半被中间软件换了证书）';
    case 'dns-fail': return '域名查不到';
    default: return '出错';
  }
}

export interface ProbeDeps {
  /** 查域名（测试注入）。 */
  lookup?: (host: string) => Promise<string[]>;
  /** 握一次手，成功回证书上的名字（测试注入）。 */
  handshake?: (host: string) => Promise<string>;
  timeoutMs?: number;
  now?: () => number;
}

function realLookup(host: string): Promise<string[]> {
  return dns.promises.lookup(host, { all: true }).then((a) => a.map((x) => x.address));
}

/**
 * 域名解析成哪几个地址：最多等 timeoutMs、绝不抛（解析不了 / 超时回空列表）。
 * 通道断线看守（是不是替身地址）与微信文件上传失败的诊断（到底连到了哪）共用这一处。
 */
export async function lookupIps(host: string, lookup: (host: string) => Promise<string[]> = realLookup, timeoutMs = 3000): Promise<string[]> {
  if (!host) return [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const ips = await Promise.race([
      lookup(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return Array.isArray(ips) ? ips.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function realHandshake(host: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, servername: host, port: 443, timeout: timeoutMs }, () => {
      const cn = sock.getPeerCertificate()?.subject?.CN || '';
      const authorized = sock.authorized;
      sock.destroy();
      if (!authorized) reject(new Error(`certificate ${sock.authorizationError || '校验没过'}`));
      else resolve(String(cn));
    });
    sock.on('timeout', () => { sock.destroy(); reject(new Error('timeout')); });
    sock.on('error', (e) => { sock.destroy(); reject(e as Error); });
  });
}

/** 测一个目标：查域名 + 握一次手。永不抛。 */
export async function probeHost(t: NetTarget, deps: ProbeDeps = {}): Promise<HostProbe> {
  const timeoutMs = deps.timeoutMs ?? 6000;
  const now = deps.now ?? Date.now;
  const t0 = now();
  let ips: string[] = [];
  try {
    ips = await (deps.lookup ?? realLookup)(t.host);
  } catch {
    ips = []; // 查不到不算致命：握手那一步会给出更准的结论
  }
  const base = { host: t.host, label: t.label, control: !!t.control, ips, fakeIp: ips.some(isFakeIp) };
  try {
    const cn = await (deps.handshake ?? ((h: string) => realHandshake(h, timeoutMs)))(t.host);
    return { ...base, verdict: 'ok', detail: cn ? `证书名 ${cn}` : '', ms: now() - t0 };
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    return { ...base, verdict: classifyError(msg), detail: msg.slice(0, 160), ms: now() - t0 };
  }
}

/**
 * 一句结论（纯函数·好测）。写给不看代码的人：说清**是谁的锅**、**怎么办**。
 * 铁规矩：没有对照组能证明「不是断网」时，绝不把话说满。
 */
export function summarize(probes: HostProbe[]): string {
  const list = probes.filter((p) => !!p);
  if (!list.length) return '这次没测成，说不出结论。';
  const ok = list.filter((p) => p.verdict === 'ok');
  const bad = list.filter((p) => p.verdict !== 'ok');
  const names = (arr: HostProbe[]) => arr.map((p) => p.label).join('、');
  if (!bad.length) return `这台电脑到${names(list)}都连得通——问题不在网络上。`;
  // 同一类毛病的合成一句说（四个目标都是同一句话时，别把同一句话抄四遍）
  const kinds = [...new Set(bad.map((p) => p.verdict))];
  const badSay = kinds.length === 1
    ? `${names(bad)}都${verdictText(kinds[0])}`
    : bad.map((p) => `${p.label}${verdictText(p.verdict)}`).join('；');
  if (!ok.length) {
    return `这台电脑到${names(bad)}全都连不上（${verdictText(bad[0].verdict)}）`
      + '——多半是这台电脑断网了，或者有软件把所有连接都拦住了。先确认能不能正常上网。';
  }
  let s2 = `同一时刻：${names(ok)}连得通，${badSay}。既然有的通、有的不通，就不是断网。`;
  const fakeAll = list.every((p) => p.fakeIp);
  const fakeBad = bad.filter((p) => p.fakeIp);
  const anyFake = list.find((p) => p.fakeIp);
  const hijacked = bad.some((p) => p.verdict === 'garbled' || p.verdict === 'cert');
  if (fakeAll && anyFake) {
    // 全局代理（虚拟网卡）模式下**所有**域名都会被接管——连得通的那个也一样（真机实况）。所以别把「被接管」当病根，
    //   真正的差别是「被送上了哪条线路」；说不准，用户照着改也改不好。这也常常是主人有意开的全局模式，
    //   不是配错了（用户 2026-09-20：「我开启的是虚拟网卡全局代理模式」）：只讲事实与办法，不教育人。
    s2 += `这台电脑开着加速 / 代理软件的全局（虚拟网卡）模式：这些域名**全都**被它接管了——连得通的那个也一样，都被解析成 ${anyFake.ips.find(isFakeIp)} 这种替身地址。`
      + '差别在被送上了哪条线路：不通的这几个走的那条连不上它们（回来的根本不是加密数据）。';
  } else if (fakeBad.length) {
    s2 += `它把${names(fakeBad)}的域名解析成了 ${fakeBad[0].ips.find(isFakeIp)} 这种替身地址（连得通的那几个没有），连上之后回来的也不是正常加密数据。`;
  } else if (hijacked) {
    s2 += '这台电脑上有软件（加速 / 代理 / 安全软件）在拦这几个：连上之后回来的不是正常加密数据。';
  }
  if (fakeAll || fakeBad.length || hijacked) {
    s2 += '要让这几个通道恢复：在那个加速 / 代理软件里，把微信、企业微信、钉钉、飞书这类国内服务设成「直连」（全局模式下它们会跟着一起走代理）；'
      + '改好后通道自动恢复，不用重新扫码、也不用重新配置。';
  } else {
    s2 += '请检查这几家的配置与这台电脑的网络设置；恢复后通道会自动接上。';
  }
  return s2;
}

export interface NetCheckResult {
  at: number;
  probes: HostProbe[];
  conclusion: string;
}

/** 跑一遍自检（目标写死、并发跑、永不抛）。 */
export async function runNetCheck(deps: ProbeDeps & { targets?: readonly NetTarget[] } = {}): Promise<NetCheckResult> {
  const targets = deps.targets ?? NET_TARGETS;
  const raw = await Promise.all(targets.map((t) => probeHost(t, deps).catch((): HostProbe => ({
    host: t.host, label: t.label, control: !!t.control, ips: [], fakeIp: false, verdict: 'error', detail: '', ms: 0,
  }))));
  // 这一趟认出来的替身地址段：记下（通道断线提醒查单个域名时也认得出），并把落在段里的目标补标上（结论才说得清）
  learnedFakePrefixes.clear();
  for (const k of sharedFakePrefixes(raw)) learnedFakePrefixes.add(k);
  const probes = raw.map((p) => (!p.fakeIp && p.ips.some(isFakeIp) ? { ...p, fakeIp: true } : p));
  return { at: (deps.now ?? Date.now)(), probes, conclusion: summarize(probes) };
}

/** 自检结论缓存：短时间内多条提醒共用同一份（别为每条提醒都去握一遍手）。 */
const CACHE_MS = 5 * 60_000;
let cached: NetCheckResult | null = null;
export async function cachedNetCheck(deps: ProbeDeps & { targets?: readonly NetTarget[] } = {}): Promise<NetCheckResult> {
  const now = (deps.now ?? Date.now)();
  if (cached && now - cached.at < CACHE_MS) return cached;
  cached = await runNetCheck(deps);
  return cached;
}
/** 清掉缓存（测试与「手动再测一次」用）。 */
export function resetNetCheckCache(): void {
  cached = null;
}
