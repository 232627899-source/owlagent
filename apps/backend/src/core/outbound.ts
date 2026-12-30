import dns from 'node:dns';
import net, { type LookupFunction } from 'node:net';
import type { Agent, buildConnector, Dispatcher, Headers, RequestInit, Response } from 'undici';
import { undici } from './undici.js';
import { isPublicMode } from '../config/paths.js';

const PRIVATE_ENDPOINT_ERROR = '出于安全，不允许请求内网/本地地址';
const MAX_REDIRECTS = 5;

export interface OutboundPolicy {
  allowPrivate?: boolean;
}

type Connector = ReturnType<typeof buildConnector>;

export interface OutboundFetchOptions extends OutboundPolicy {
  lookup?: LookupFunction;
  proxyDispatcher?: Dispatcher;
  connector?: Connector;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  maxRedirects?: number;
}

export function outboundPolicyFor(role?: string): OutboundPolicy & { allowPrivate: boolean } {
  return {
    allowPrivate: !isPublicMode() || role === 'admin' || process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS === '1',
  };
}

export function assertPublicEndpoint(
  rawUrl: string,
  opts: { allowLoopback?: boolean } = {},
): { ok: true } | { ok: false; error: string } {
  const allowLoopback = Boolean(opts.allowLoopback);
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, error: '接入地址格式不正确' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '接入地址必须以 http:// 或 https:// 开头' };
  }
  const host = u.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (!host) return { ok: false, error: PRIVATE_ENDPOINT_ERROR };
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return allowLoopback ? { ok: true } : { ok: false, error: PRIVATE_ENDPOINT_ERROR };
  }
  if (host.endsWith('.local')) return { ok: false, error: PRIVATE_ENDPOINT_ERROR };
  const v4 = parseIPv4(host);
  if (v4) return isPrivateV4(v4, allowLoopback) ? { ok: false, error: PRIVATE_ENDPOINT_ERROR } : { ok: true };
  if (host.includes(':')) {
    return isPrivateV6(host, allowLoopback) ? { ok: false, error: PRIVATE_ENDPOINT_ERROR } : { ok: true };
  }
  if (!host.includes('.')) return { ok: false, error: PRIVATE_ENDPOINT_ERROR };
  return { ok: true };
}

export function assertOutboundEndpoint(
  rawUrl: string,
  policy: OutboundPolicy = {},
): { ok: true } | { ok: false; error: string } {
  const allowPrivate = policy.allowPrivate ?? outboundPolicyFor().allowPrivate;
  if (!allowPrivate) return assertPublicEndpoint(rawUrl);
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, error: '接入地址格式不正确' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '接入地址必须以 http:// 或 https:// 开头' };
  }
  return u.hostname ? { ok: true } : { ok: false, error: PRIVATE_ENDPOINT_ERROR };
}

export function assertSecureTransportTransition(from: string | URL, to: string | URL): void {
  const previous = from instanceof URL ? from : new URL(from);
  const next = to instanceof URL ? to : new URL(to);
  if (previous.protocol === 'https:' && next.protocol !== 'https:') {
    throw new Error('HTTPS 出站不得降级为 HTTP');
  }
}

const SAFE_CROSS_ORIGIN_HEADERS = new Set([
  'accept',
  'accept-charset',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-unmodified-since',
  'pragma',
  'range',
  'user-agent',
]);

export function headersForOriginTransition(
  input: ConstructorParameters<typeof Headers>[0],
  from: string | URL,
  to: string | URL,
): Headers {
  const { Headers } = undici();
  const headers = new Headers(input);
  const previous = from instanceof URL ? from : new URL(from);
  const next = to instanceof URL ? to : new URL(to);
  if (previous.origin === next.origin) return headers;
  const safe = new Headers();
  headers.forEach((value, key) => {
    if (SAFE_CROSS_ORIGIN_HEADERS.has(key.toLowerCase())) safe.append(key, value);
  });
  return safe;
}

function parseIPv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as [number, number, number, number];
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

function isPrivateV4([a, b]: [number, number, number, number], allowLoopback = false): boolean {
  if (a === 0) return !allowLoopback;
  if (a === 127) return !allowLoopback;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

const nonPublicV6Cidrs = new net.BlockList();
nonPublicV6Cidrs.addSubnet('fe80::', 10, 'ipv6');
nonPublicV6Cidrs.addSubnet('ff00::', 8, 'ipv6');

function isPrivateV6(host: string, allowLoopback = false): boolean {
  const h = host.toLowerCase();
  if (h === '::1') return !allowLoopback;
  if (h === '::') return true;
  if (net.isIP(h) === 6 && nonPublicV6Cidrs.check(h, 'ipv6')) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
  const embedded = embeddedIPv4FromV6(h);
  return Boolean(embedded && isPrivateV4(embedded, allowLoopback));
}

function embeddedIPv4FromV6(h: string): [number, number, number, number] | null {
  const dotted = h.match(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return parseIPv4(dotted[1]);
  const match = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (!match) return null;
  const hi = parseInt(match[1], 16);
  const lo = parseInt(match[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isNonPublicAddress(address: string): boolean {
  const host = address.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  const v4 = parseIPv4(host);
  if (v4) return isPrivateV4(v4);
  if (host.includes(':')) return isPrivateV6(host);
  return true;
}

const defaultLookup = dns.lookup as LookupFunction;

async function checkedAddresses(
  hostname: string,
  allowPrivate: boolean,
  lookup: LookupFunction,
): Promise<dns.LookupAddress[]> {
  const literalFamily = net.isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await new Promise<dns.LookupAddress[]>((resolve, reject) => {
        lookup(hostname, { all: true, verbatim: true }, (error, address) => {
          if (error) {
            reject(error);
            return;
          }
          const all = Array.isArray(address) ? address : [{ address, family: familyOrDefault(address) }];
          resolve(all);
        });
      });
  if (!addresses.length) throw new Error(`DNS 未返回可用地址：${hostname}`);
  if (!allowPrivate && addresses.some((entry) => isNonPublicAddress(entry.address))) {
    throw new Error(PRIVATE_ENDPOINT_ERROR);
  }
  return addresses;
}

function familyOrDefault(_address: string): number {
  return 4;
}

function checkedLookup(allowPrivate: boolean, lookup: LookupFunction): LookupFunction {
  return (hostname, options, callback) => {
    void checkedAddresses(hostname, allowPrivate, lookup).then((addresses) => {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    }).catch((error: NodeJS.ErrnoException) => callback(error, '', 0));
  };
}

function secureConnector(
  allowPrivate: boolean,
  lookup: LookupFunction,
  base?: Connector,
): Connector {
  const connector = base ?? undici().buildConnector({ lookup: checkedLookup(allowPrivate, lookup) });
  return (options, callback) => {
    let settled = false;
    try {
      connector(options, (error, socket) => {
        if (settled) return;
        settled = true;
        if (error) {
          callback(error, null);
          return;
        }
        if (!allowPrivate && (!socket.remoteAddress || isNonPublicAddress(socket.remoteAddress))) {
          const actual = socket.remoteAddress;
          socket.destroy();
          callback(new Error(actual ? PRIVATE_ENDPOINT_ERROR : '无法核验出站连接的真实地址'), null);
          return;
        }
        callback(null, socket);
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        callback(error as Error, null);
      }
    }
  };
}

const sharedDirectAgents = new Map<boolean, Agent>();

function directAgent(
  allowPrivate: boolean,
  lookup: LookupFunction,
  connector?: Connector,
): { dispatcher: Agent; owned: boolean } {
  const { Agent } = undici();
  if (connector || lookup !== defaultLookup) {
    return { dispatcher: new Agent({ connect: secureConnector(allowPrivate, lookup, connector) }), owned: true };
  }
  let agent = sharedDirectAgents.get(allowPrivate);
  if (!agent) {
    agent = new Agent({ connect: secureConnector(allowPrivate, lookup) });
    sharedDirectAgents.set(allowPrivate, agent);
  }
  return { dispatcher: agent, owned: false };
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 重定向或拒绝目标时仍按原安全结论继续。
  }
}

export async function outboundFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: OutboundFetchOptions = {},
): Promise<Response> {
  const allowPrivate = options.allowPrivate ?? outboundPolicyFor().allowPrivate;
  const lookup = options.lookup ?? defaultLookup;
  const initialGuard = assertOutboundEndpoint(rawUrl, { allowPrivate });
  if (!initialGuard.ok) throw new Error(initialGuard.error);
  let current = new URL(rawUrl);

  const {
    dispatcher: _callerDispatcher,
    redirect: _callerRedirect,
    headers: initialHeaders,
    method: initialMethod,
    body: initialBody,
    ...rest
  } = init;
  const { Headers, fetch } = undici();
  let headers = new Headers(initialHeaders);
  let method = initialMethod ?? 'GET';
  let body = initialBody;
  const direct = options.proxyDispatcher ? null : directAgent(allowPrivate, lookup, options.connector);
  const dispatcher = options.proxyDispatcher ?? direct!.dispatcher;
  const fetcher = options.fetchImpl ?? fetch;
  // 允许内网且直连时，由 secureConnector 在建立连接时解析一次，复用连接时无需重复查询。
  // 公网受限请求、代理及自定义传输仍逐跳预检 DNS，实际连接时照常校验地址。
  const preflight = !allowPrivate || options.proxyDispatcher || options.connector || options.fetchImpl;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  let redirects = 0;
  let returned = false;
  try {
    for (;;) {
      if (preflight) await checkedAddresses(current.hostname.replace(/^\[|\]$/g, ''), allowPrivate, lookup);
      const response = await fetcher(current.toString(), {
        ...rest,
        method,
        headers,
        body,
        redirect: 'manual',
        dispatcher,
      });
      const redirect = [301, 302, 303, 307, 308].includes(response.status);
      const location = response.headers.get('location');
      if (!redirect || !location) {
        returned = true;
        return response;
      }
      await cancelBody(response);
      if (redirects >= maxRedirects) throw new Error('出站重定向次数过多');
      redirects++;
      const next = new URL(location, current);
      const guard = assertOutboundEndpoint(next.toString(), { allowPrivate });
      if (!guard.ok) throw new Error(guard.error);
      assertSecureTransportTransition(current, next);
      headers = headersForOriginTransition(headers, current, next);
      if (
        ((response.status === 301 || response.status === 302) && method.toUpperCase() === 'POST')
        || (response.status === 303 && !['GET', 'HEAD'].includes(method.toUpperCase()))
      ) {
        method = 'GET';
        body = undefined;
        for (const name of ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type', 'digest', 'expect', 'transfer-encoding']) {
          headers.delete(name);
        }
      }
      current = next;
    }
  } catch (error) {
    if (error instanceof Error && error.cause instanceof Error && error.cause.message.includes(PRIVATE_ENDPOINT_ERROR)) {
      throw error.cause;
    }
    throw error;
  } finally {
    if (direct?.owned) {
      if (returned) void direct.dispatcher.close().catch(() => undefined);
      else void direct.dispatcher.destroy().catch(() => undefined);
    }
  }
}
