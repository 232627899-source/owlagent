import dns from 'node:dns';
import type { ChannelsStore, PublicChannel } from '../channels/store.js';
import { runtimeStateOf, type GatewayRuntimes, type GatewayRuntimeState } from './routes.js';
import * as alerts from '../core/alerts.js';
import { cachedNetCheck, isFakeIp, lookupIps } from '../core/netcheck.js'; // 「替身地址」判断、限时解析与网络自检的唯一真源
import { createLogger } from '../core/logger.js';

const log = createLogger('gateway-outage');

/**
 * 外部通道「持续连不上」看守（2026-09-18·真机：本机代理软件开着虚拟网卡模式、把国内聊天工具的连接拦坏了——
 * 个人微信通道一整夜收不到消息，钉钉、企业微信同病，系统却一声没吭，只在日志里刷了两千多行）。
 *
 * 随通道对账每 30 秒巡一遍（与网关管理面板同一套「真在线」判定·gateways/routes.ts runtimeStateOf）：
 *  · 某个启用、有凭据的通道连续 10 分钟连不上（一直在连 / 个人微信久没成功取到一轮消息）→ 经告警总线提醒一次
 *    （网页收件箱必达——这时聊天工具本身多半也断着，指望不上）；
 *  · 连上了就把提醒收回（恢复后再断，照常再提醒）；通道被停用 / 删除了，提醒也一并收回；
 *  · 认得出「代理软件接管了连接」：本机把该平台服务器的域名解析成 198.18.x.x 这种替身地址——直接告诉你去代理软件里设直连。
 * 只看、只提醒，绝不动任何连接（重连照旧由各网关自己负责）。
 */

/** 连不上多久才提醒。 */
export const OUTAGE_ALERT_AFTER_MS = 10 * 60_000;
/** 个人微信是长轮询（一轮约 35 秒）：超过这么久没成功取到一轮，就算「这会儿连不上」。 */
const POLL_STALE_MS = 2 * 60_000;

/** 各平台的服务器域名（只用来判断本机是不是把它解析成了代理软件的替身地址）。 */
const PLATFORM_HOST: Record<string, string> = {
  wechat: 'ilinkai.weixin.qq.com',
  wecom: 'openws.work.weixin.qq.com',
  dingtalk: 'api.dingtalk.com',
  feishu: 'open.feishu.cn',
};
const PLATFORM_LABEL: Record<string, string> = { wechat: '个人微信', wecom: '企业微信', dingtalk: '钉钉', feishu: '飞书' };
/** 「设成直连」那句里对应的通称（个人微信就是「微信」）。 */
const PEER_NAME: Record<string, string> = { wechat: '微信', wecom: '企业微信', dingtalk: '钉钉', feishu: '飞书' };

export type HostLookup = (host: string, opts: { all: true }) => Promise<Array<{ address: string }>>;

/** 本机是不是把这个服务器域名解析成了替身地址（＝连接会被代理软件接管）。最多等 3 秒、绝不抛。 */
export async function resolvesToFakeIp(
  host: string,
  lookup: HostLookup = (h, o) => dns.promises.lookup(h, o),
  timeoutMs = 3000,
): Promise<boolean> {
  const ips = await lookupIps(host, (h) => lookup(h, { all: true }).then((a) => (Array.isArray(a) ? a.map((x) => x?.address) : [])), timeoutMs);
  return ips.some(isFakeIp);
}

/**
 * 这一刻通道连不连得上：'up'＝连着；数字＝从什么时候开始连不上；'n/a'＝不归这里管
 * （没启用 / 没凭据 / 本进程没在跑它的循环——未登录、已停用这类，面板另有说法，不是断网）。
 * 纯函数。
 */
export function downSinceOf(
  c: Pick<PublicChannel, 'platform' | 'enabled' | 'hasCredentials'>,
  st: GatewayRuntimeState | undefined,
  now: number,
): number | 'up' | 'n/a' {
  if (!c.enabled || !c.hasCredentials || !st) return 'n/a';
  if (c.platform === 'wechat') {
    // 个人微信：循环在跑就算 live；看的是「最近一轮成功取消息」——一轮都没成功过，从循环拉起算起
    if (!st.live) return 'n/a';
    if (!st.lastHeartbeat) return st.connectedAt ?? now;
    return now - st.lastHeartbeat > POLL_STALE_MS ? st.lastHeartbeat : 'up';
  }
  if (st.live) return 'up';
  if (st.attempting) return now; // 长连接正在连却一直没连上：从第一次看见算起（看守自己记着最早那次）
  return 'n/a';
}

/** 给人看的一段话：连不上多久了、多半是什么原因、怎么办。selfCheck＝这一刻的网络自检结论（有就附在最后）。 */
export function outageAlertText(o: { platform: string; channelName: string; minutes: number; fakeIp: boolean; lastError?: string; selfCheck?: string }): string {
  const label = PLATFORM_LABEL[o.platform] || o.platform;
  const name = (o.channelName || '').trim() || label;
  const head = `⚠️ ${label}通道「${name}」已经 ${o.minutes} 分钟连不上${label}的服务器了，这段时间收不到、也发不出消息。`;
  // 自检结论放在最后：它带着**同一时刻的对照**（谁通谁不通），是「不是断网」这句话的凭据。
  const sc = (o.selfCheck || '').trim();
  const tail = sc ? `\n\n刚才自检了一下：${sc}` : '';
  if (o.fakeIp) {
    // 「以及…」只列另外几家（实测：钉钉通道那句一度写成「把钉钉（以及微信、企业微信、钉钉、飞书…）」，重复了）
    const peers = ['微信', '企业微信', '钉钉', '飞书'].filter((p) => p !== PEER_NAME[o.platform]).join('、');
    return head
      + `原因多半在这台电脑上：加速 / 代理软件开着「虚拟网卡（TUN）」模式，把到${label}服务器的连接接管了，却没接好。`
      + `请在代理软件里把${label}（以及${peers}这类国内服务）设成「直连」，或者关掉虚拟网卡模式。`
      + '改好后通道会自动恢复，不用重新扫码、也不用重新配置。'
      + tail;
  }
  const err = (o.lastError || '').trim();
  return head
    + (err ? `最近一次的出错信息：${err.slice(0, 160)}。` : '')
    + '请检查这台电脑能不能正常上网、代理软件的设置和通道的配置对不对；恢复后通道会自动接上。'
    + tail;
}

/** 告警钥匙（也是看守记账的键）：平台 + 工作区 + 通道 id 前 8 位。 */
function outageKey(platform: string, workspaceKey: string, channelId: string): string {
  return `gateway:down:${platform}:${workspaceKey}:${channelId.slice(0, 8)}`;
}

/** 当前在跑的那只看守（bootstrap 建好后登记）——「外部通道」页面据它叠上实时断线状态。 */
let activeWatch: GatewayOutageWatch | null = null;
export function setActiveOutageWatch(w: GatewayOutageWatch | null): void {
  activeWatch = w;
}
/** 某通道从什么时候开始连不上（没登记看守 / 连得上 / 不归看守管 → undefined）。只读。 */
export function channelOutageSince(platform: string, workspaceKey: string, channelId: string): number | undefined {
  return activeWatch?.outageSince(platform, workspaceKey, channelId);
}

export interface OutageWatchDeps {
  store: Pick<ChannelsStore, 'list'>;
  runtimes: GatewayRuntimes;
  /** 要巡的工作区键（与通道对账同一份：channelsStore.allKeys）。 */
  keys: () => string[];
  raise?: typeof alerts.raise;
  clear?: typeof alerts.clear;
  now?: () => number;
  /** 判断本机是不是把某域名解析成了替身地址（默认真查 DNS·测试注入）。 */
  fakeIpOf?: (host: string) => Promise<boolean>;
  /** 网络自检结论（默认真跑·5 分钟内多条提醒共用同一份·测试注入）。返回空串＝这次没测成，提醒照发。 */
  netCheck?: () => Promise<string>;
  thresholdMs?: number;
}

export class GatewayOutageWatch {
  /** 告警钥匙 → 最早看见它连不上的时刻。 */
  private readonly downSince = new Map<string, number>();
  /** 已经提醒过、还没收回的。 */
  private readonly raised = new Set<string>();
  /** 本进程里确认过「连得上」的：头一回确认时顺手收回重启前留下、没来得及收的旧提醒。 */
  private readonly settled = new Set<string>();

  constructor(private readonly deps: OutageWatchDeps) {}

  /** 这个通道从什么时候开始连不上（巡查记着的最早那次）；连得上 / 没在记就回 undefined。 */
  outageSince(platform: string, workspaceKey: string, channelId: string): number | undefined {
    return this.downSince.get(outageKey(platform, workspaceKey, channelId));
  }

  /** 巡一遍：连不上满 10 分钟就提醒一次、连上了就收回。永不抛；返回这一轮新发出的提醒条数。 */
  async check(): Promise<number> {
    const d = this.deps;
    const raise = d.raise ?? alerts.raise;
    const clear = d.clear ?? alerts.clear;
    const threshold = d.thresholdMs ?? OUTAGE_ALERT_AFTER_MS;
    let fired = 0;
    const seen = new Set<string>();
    try {
      const now = (d.now ?? Date.now)();
      let keys: string[] = [];
      try {
        keys = d.keys();
      } catch {
        keys = [];
      }
      for (const wk of keys) {
        let channels: PublicChannel[] = [];
        try {
          channels = d.store.list(wk).channels;
        } catch {
          continue;
        }
        for (const c of channels) {
          const rt = d.runtimes[c.platform];
          if (!rt) continue;
          const key = outageKey(c.platform, wk, c.id);
          seen.add(key);
          const label = PLATFORM_LABEL[c.platform] || c.platform;
          const since = downSinceOf(c, runtimeStateOf(rt, wk, c.id), now);
          if (since === 'up' || since === 'n/a') {
            // 连上了 / 不再归这里管（停用、删掉、退出登录）：提醒收回；首次确认连得上时也收一次（清掉重启前的旧提醒）
            if (this.raised.has(key) || (since === 'up' && !this.settled.has(key))) clear(key);
            if (this.raised.has(key) && since === 'up') log.info(`${label}通道已恢复连接：${wk}/${c.id.slice(0, 8)}…`);
            this.raised.delete(key);
            this.downSince.delete(key);
            if (since === 'up') this.settled.add(key);
            continue;
          }
          const first = Math.min(this.downSince.get(key) ?? since, since);
          this.downSince.set(key, first);
          if (this.raised.has(key) || now - first < threshold) continue;
          this.raised.add(key);
          fired += 1;
          const minutes = Math.max(1, Math.round((now - first) / 60_000));
          // 自检：拿同一时刻别的目标做对照，把「是谁的锅」说死。跑不成就当没有，绝不因此不提醒。
          //   先跑自检再查替身地址（2026-09-25）：各家代理软件的替身地址段不一样（本机实测 198.20.x.x），
          //   自检那一趟会把本机用的段认出来——先认段、再查这个通道的域名，才不会漏认。
          let selfCheck = '';
          try {
            selfCheck = await (d.netCheck ?? (() => cachedNetCheck({ timeoutMs: 4000 }).then((r) => r.conclusion)))();
          } catch {
            selfCheck = '';
          }
          const fakeIp = await (d.fakeIpOf ?? ((h: string) => resolvesToFakeIp(h)))(PLATFORM_HOST[c.platform] || '');
          raise(key, 'warn', outageAlertText({ platform: c.platform, channelName: c.name, minutes, fakeIp, lastError: c.lastError, selfCheck }), {
            fp: fakeIp ? 'channel-down-tun' : 'channel-down',
          });
          log.warn(`${label}通道已连续 ${minutes} 分钟连不上服务器，已提醒：${wk}/${c.id.slice(0, 8)}…${fakeIp ? '（本机把服务器域名解析成了代理软件的替身地址）' : ''}`);
        }
      }
      // 通道整条没了（被删）：记账与提醒一并收掉
      for (const key of [...this.downSince.keys()]) if (!seen.has(key)) this.downSince.delete(key);
      for (const key of [...this.raised]) {
        if (!seen.has(key)) {
          clear(key);
          this.raised.delete(key);
        }
      }
    } catch (e) {
      log.warn(`通道断线巡查出岔（不影响任何连接）：${(e as Error).message}`);
    }
    return fired;
  }
}
