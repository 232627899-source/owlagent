/**
 * VPN 直连状态管理（用户 2026-09-01「扫码直连 VPN，不用开 Karing」）：
 * 扫/贴一条 vless:// 配置 → 起回环代理桥 → 「网络代理」字段自动指到回环口 → 全链海外流量经 VPN 出海。
 * 断开＝拆桥 + 代理字段回到连接前的样子。节点落盘 vpn-config.json（数据根），重启后由用户一键重连。
 * 整机出海（改系统代理）的接管与还原在 net/sysproxy-takeover.ts，三个系统共用。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createLogger } from '../core/logger.js';
import { writeJsonAtomic } from '../core/safe-store.js'; // T108：节点配置改走原子写 + 0o600
import { activeVault } from '../core/vault.js'; // T108：节点 uri（含 UUID 凭据）经保险库加密落盘
import { setUiProxy, getUiProxy, notifyProxyChanged, proxyConfigDiffersOnDisk, rereadSystemProxy } from '../core/proxy.js';
import * as alerts from '../core/alerts.js'; // T143：节点宕了主动告警到人（此前只落日志、用户完全不知情）
import { isPublicMode } from '../config/paths.js';
import { registerScope } from '../core/runtime-scope.js';
import type { VlessBridge } from './vless.js';
import { parseVlessUri, type VlessConfig } from './vless-config.js';
import { SYSPROXY_RECORD, SystemProxyTakeover, portAlive, type TakeoverDeps } from './sysproxy-takeover.js';

const log = createLogger('vpn');

interface VpnSession {
  config: VlessConfig;
  uri: string;
  bridge: VlessBridge;
  at: number;
}

let session: VpnSession | null = null;
let lastError = '';
let configFile = '';
let savedUri = ''; // 已保存的节点配置（断开不丢——Karing 式随时开关不用重配，2026-09-02 用户明令）
/**
 * 开机是否自动连 VPN。**恒为 false**（用户 2026-09-07 明令：「不要自动连接 VPN」「每次启动需要用户手动启动」）。
 *
 * 保留这个常量而不是把连接代码删掉，是为了让「为什么不连」在代码里看得见、也让日后要改回去只需改一个字。
 * 能力一点没少：存档节点照旧读进内存，界面上一键就能连；变的只是**由用户决定什么时候出海**——
 * VPN 一连，出海路径就变了，这种事该由人点头，不该开机默默发生。
 */
const AUTO_CONNECT_ON_BOOT = false;
/** 回环桥固定口（钉死才能让系统代理指针在重启后仍有效）。 */
export const VPN_BRIDGE_PORT = 17890;

let takeover = new SystemProxyTakeover({ recordFile: '', defaultPort: VPN_BRIDGE_PORT }); // 整机出海：系统代理接管与还原（initVpn 里换成带存档的）
let sysProxyNote = ''; // 整机出海没自动开成的原因（给界面看；开成了或断开了就清空）
let stuckNote = ''; // 系统代理没还原成时的说明（断开之后也一直给界面看，直到真的还原好）
let sysWatchdog: NodeJS.Timeout | null = null; // 系统代理值守：被外部改写就拉回
let loopback = ''; // 连着时填进「网络代理」字段的回环口（落盘，重启后据此认出那是我们填的）
let uiProxyBefore: string | null = null; // 连接前管理员自己填的代理，断开后放回去
let nodePatrol: NodeJS.Timeout | null = null; // 节点质量巡检（T42）：连着时每 5 分钟探活一次
let lastNodeProbe: { ok: boolean; ms: number; at: number } | null = null;

/**
 * 连接、断开、开关整机出海、值守，一次只做一件（2026-12-23）：
 * 这几件事都是「读系统设置 → 再改」，中间夹着等待，交错起来会把刚还原好的系统代理又指回一个正在关的口。
 */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

let fakeSystem = false; // 测试给了假执行器
/**
 * 这台机器上连还原都不许碰系统代理：测试机用 OWLAGENT_VPN_NO_AUTOSYS=1 关掉；
 * 单元测试里没给假执行器的一律不动手——忘了设那个开关，也绝不许跑个测试就改了开发机的系统代理。
 */
function systemProxyOffLimits(): string | null {
  if (process.env.OWLAGENT_VPN_NO_AUTOSYS === '1') return '这台机器设置了不改系统代理（环境变量 OWLAGENT_VPN_NO_AUTOSYS=1）。要用整机出海，请去掉这个设置后重启 OwlAgent';
  if (process.env.NODE_TEST_CONTEXT && !fakeSystem) return '测试里没有给假执行器，不动真机的系统代理';
  return null;
}

/** 不能把系统代理指到我们这里的原因；null＝可以。自动开和手动开都要过这一关，关和还原不受它限制。 */
function takeoverForbidden(): string | null {
  return systemProxyOffLimits() ?? (isPublicMode() ? '公开模式（云端部署）不改服务器的系统代理，整机出海只能在本机上用' : null);
}

/** 那个口上有没有别的程序在用。这条连接自己的桥不算：断开、停止时它马上就要关，不能拿它当理由不还原。 */
const usedByOthers = async (port: number): Promise<boolean> => session?.bridge.port !== port && portAlive(port);

/** 「网络代理」字段里现在这个值是不是我们连接时填的回环口。 */
function isOurLoopback(v: string | null): boolean {
  return !!v && (v === loopback || v === `http://127.0.0.1:${VPN_BRIDGE_PORT}`);
}

/** 把「网络代理」字段放回连接前的样子：管理员自己填过就还给他，没填过就清空；期间他改成了别的就不动。 */
function resetUiProxy(): void {
  if (isOurLoopback(getUiProxy())) {
    if (uiProxyBefore) setUiProxy(uiProxyBefore);
    else setUiProxy('');
  }
  uiProxyBefore = null;
  loopback = '';
}

/** 节点探活（T42·2026-09-03）：TCP 直连节点端口，通/不通+耗时。 */
function probeNode(host: string, port: number, timeoutMs = 5000): Promise<{ ok: boolean; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host, port, timeout: timeoutMs }, () => { s.destroy(); resolve({ ok: true, ms: Date.now() - t0 }); });
    s.once('timeout', () => { s.destroy(); resolve({ ok: false, ms: Date.now() - t0 }); });
    s.once('error', () => resolve({ ok: false, ms: Date.now() - t0 }));
  });
}

function startNodePatrol(): void {
  if (nodePatrol) return;
  const run = (): void => {
    const cur = session;
    if (!cur) return;
    const { host, port } = cur.config;
    void probeNode(host, port).then((r) => {
      if (session !== cur) return; // 探的这会儿已经断开 / 换了节点：这个结果不作数
      lastNodeProbe = { ...r, at: Date.now() };
      if (!r.ok) {
        log.warn(`VPN 节点探活失败：${host}:${port}（不通）——节点可能已宕，建议换节点`);
        // T143：节点不通＝海外通道整条链路断了，得让人知道；恢复即 clear，同一情况 24h 只说一次。
        alerts.raise('vpn:node', 'warn', `⚠️ VPN 节点探活不通（${host}:${port}）——节点可能已宕，建议在「网络」里换个节点；在那之前海外模型/海外站点可能都够不着。`, { fp: 'down' });
      } else {
        if (r.ms > 2000) log.warn(`VPN 节点很慢：${r.ms}ms——浏览海外站点会明显卡顿，可考虑换节点`); // 「慢」只记日志：每 5 分钟一探，慢节点会天天吵人
        alerts.clear('vpn:node');
      }
    });
  };
  nodePatrol = setInterval(run, 5 * 60_000);
  nodePatrol.unref();
  run();
}

function stopNodePatrol(): void {
  if (nodePatrol) { clearInterval(nodePatrol); nodePatrol = null; }
  lastNodeProbe = null;
}

/** 系统代理值守（2026-09-02 真机坑：注册表被外部改回死桥口，浏览器全网撞死）：
 *  整机出海开着期间每 20 秒核对一次——系统代理不指当前桥口就立即改回并广播，绝不留死代理。
 *  macOS 换了网卡（拔网线改用无线）也靠这一拍跟过去。 */
let watchFailed = ''; // 同一个原因只记一次日志，免得每 20 秒刷一行
function startSysProxyWatchdog(): void {
  if (sysWatchdog) return;
  watchFailed = '';
  sysWatchdog = setInterval(() => {
    void exclusive(async () => {
      if (!takeover.active || !session) return; // 排队等到的时候可能已经断开了
      try {
        const was = await takeover.check();
        if (was) log.warn(`系统代理被外部改动（现为 ${was}），已拉回 127.0.0.1:${session.bridge.port}`);
        watchFailed = '';
      } catch (e) {
        const why = (e as Error).message; // 读不了 / 改不动：下次再看
        if (why !== watchFailed) log.warn(`系统代理值守没拉回来：${why}`);
        watchFailed = why;
      }
    });
  }, 20_000);
  sysWatchdog.unref();
}

function stopSysProxyWatchdog(): void {
  if (sysWatchdog) { clearInterval(sysWatchdog); sysWatchdog = null; }
}

/**
 * 落盘节点配置：uri 里带着 UUID＝凭据，一律经保险库加密（T108，此前是明文躺在数据根）。
 * sys 参数显式传入——启动迁移时必须带上**文件里读到的**那个值，
 * 复用裸 persist() 会把当时还是 false 的内存态写回去、把用户的「整机出海」偏好抹掉。
 */
function persistWith(sys: boolean): void {
  try {
    if (!configFile) return;
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    const v = activeVault();
    // 连着的时候一并记下「填进去的回环口」和「管理员原来填的代理」（可能带账号口令，同样加密）：重启后才认得出、放得回
    const ui = loopback ? { loopback, ...(uiProxyBefore && v ? { uiProxyEncrypted: v.encrypt(uiProxyBefore) } : {}) } : {};
    // 有保险库就写密文；拿不到（单测直调、未经 bootstrap）退回旧明文形态并记一句 warn——
    // 绝不因为拿不到保险库就把「配置能存住」这条能力丢掉。
    const body = v && savedUri
      ? { uriEncrypted: v.encrypt(savedUri), sysProxy: sys, ...ui }
      : { uri: savedUri, sysProxy: sys, ...ui };
    if (!v && savedUri) log.warn('保险库未就位，VPN 节点配置本次按明文落盘（正常启动路径不会走到这里）');
    writeJsonAtomic(configFile, body, { secret: true }); // 0o600 + 原子写（与 .token/.vault-key 同口径）
  } catch { /* 落盘失败不炸（连接仍在内存生效） */ }
}

function persist(): void {
  persistWith(takeover.active);
}

/**
 * 上一次没来得及还原的系统代理（崩溃、强杀、断电）：启动时补上。没用过 VPN 的机器一个进程都不起。
 * 公开模式从不接管，但这台机器自己留有还原存档时照样要还（存档只有真改过才会有，比如改成公开模式之前开过）。
 */
function restoreLeftoverOnBoot(): void {
  if (systemProxyOffLimits()) return;
  const record = path.join(path.dirname(configFile), SYSPROXY_RECORD);
  const recorded = fs.existsSync(record);
  if (isPublicMode() ? !(recorded && takeover.hasOwnRecord()) : !(recorded || fs.existsSync(configFile))) return;
  const mine = takeover;
  void exclusive(async () => {
    const r = await mine.restoreLeftover();
    if (!fs.existsSync(record)) clearStuckProxy(); // 存档没了＝确实还好了：上一次报过「没能还原」的，把那条提醒撤掉
    if (r === 'clean' || r === 'busy') return;
    log.info(r === 'restored' ? '上次退出时没来得及还原的系统代理，已按原来的设置还原' : '系统代理还指着已经关掉的 VPN 回环口，已把它关掉（没有留下原来的设置可还原）');
    rereadSystemProxy(); // 启动早期可能已经读到过那个死口
  }).catch((e: unknown) => reportStuckProxy((e as Error).message));
}

/** 系统代理没能还原：整台机器的浏览器会打不开网页，必须让人知道、并说清怎么自己关。 */
function reportStuckProxy(why: string): void {
  stuckNote = `系统代理没能还原（${why}）——浏览器可能打不开网页，请到系统的网络代理设置里手动关掉指向 127.0.0.1 的代理；断开 VPN、停止或下次启动 OwlAgent 时都会再试一次`;
  log.error(stuckNote);
  alerts.raise('vpn:sysproxy', 'error', `⚠️ ${stuckNote}`, { fp: 'stuck' });
}

function clearStuckProxy(): void {
  stuckNote = '';
  alerts.clear('vpn:sysproxy');
}

/** bootstrap 启动时调用：补还原系统代理，再把存档节点读进来（不自动连接，见下）。deps 只供测试替换执行器。 */
export function initVpn(appDataRoot: string, deps: Partial<TakeoverDeps> = {}): void {
  configFile = path.join(appDataRoot, 'vpn-config.json');
  fakeSystem = !!deps.runner;
  takeover = new SystemProxyTakeover({ recordFile: path.join(appDataRoot, SYSPROXY_RECORD), defaultPort: VPN_BRIDGE_PORT, isPortAlive: usedByOthers, ...deps });
  stuckNote = '';
  restoreLeftoverOnBoot(); // 放在读配置之前：配置丢了、解不开，系统代理一样要还原
  let uri = '';
  let wantSys = false;
  let wasPlain = false; // 读到的是老明文形态 → 连接前先迁成密文
  try {
    const j = JSON.parse(fs.readFileSync(configFile, 'utf8')) as { uri?: string; uriEncrypted?: string; sysProxy?: boolean; loopback?: string; uiProxyEncrypted?: string };
    wantSys = !!j.sysProxy;
    // 本轮没连，把上一轮填进「网络代理」的回环口清掉（免得海外流量撞上一个已经失效的代理口）。
    // 只清我们自己填的那个：管理员手填的代理原样留着——此前每次启动都把它一起清了（2026-12-23 修）。
    loopback = typeof j.loopback === 'string' ? j.loopback : '';
    try {
      uiProxyBefore = (j.uiProxyEncrypted && activeVault()?.decrypt(j.uiProxyEncrypted)) || null;
    } catch {
      uiProxyBefore = null; // 主密钥换过：解不开就当没填过，下面节点那一步会如实告警
    }
    resetUiProxy();
    if (j.uriEncrypted) {
      const v = activeVault();
      try {
        uri = (v ? v.decrypt(j.uriEncrypted) : '').trim();
      } catch {
        // 主钥换过 / 坏过 → 解不开。**绝不改写这个文件**：主钥日后从 .vault-key.bak 恢复，配置还能用回来。
        lastError = 'VPN 节点配置解不开（主密钥可能已更换或损坏）——请到「使用体验 → VPN 直连」重新扫码或粘贴一次节点';
        log.warn(lastError);
        alerts.raise('vpn:config', 'warn', `⚠️ ${lastError}`, { fp: 'undecryptable' });
        return;
      }
    } else {
      uri = (j.uri || '').trim();
      wasPlain = !!uri;
    }
  } catch {
    return;
  }
  if (!uri) { savedUri = ''; return; }
  savedUri = uri;
  // ★T108 一次性迁移：老版本落的明文 vless:// 立刻改写成密文（**保持文件里原来的 sysProxy 值**），
  //   迁移排在连接之前——即使这次连不上，盘上也不再留明文凭据。
  if (wasPlain) { persistWith(wantSys); log.info('VPN 节点配置已迁入密钥保险库（原明文已覆盖）'); }

  // ★启动时**不自动连接**（用户 2026-09-07 明令：「我要的是不自动连接，每次启动需要用户手动启动」）。
  //   这里只把存档节点读进内存，让「使用体验 → VPN 直连」显示出节点名、一键就能连——
  //   配置一个字没丢、能力一点没少，只是**由用户决定什么时候出海**。
  //   为什么不是偷偷保留自动连：VPN 一连，整机/本进程的出海路径就变了，这种事该由人点头，不该开机默默发生。
  //   要恢复「开机自动连」：把下面这段 return 去掉即可（连接逻辑原样还在下面）。
  log.info(`VPN 已读到存档节点（${savedUri ? '可一键连接' : '无'}）——按设置**不自动连接**，请在「使用体验 → VPN 直连」手动开启`);
  if (!AUTO_CONNECT_ON_BOOT) return;

  // 连上后整机出海照连接时的规矩自动开（connectVpn 里同一把闸），不必在这里另写一遍。
  void connectVpn(uri, true).catch((e) => {
    lastError = `VPN 自动重连失败：${(e as Error).message}`;
    log.warn(lastError);
  });
}

/**
 * 盘上存档的 VPN 节点是否已不是运行中记着的这一份（一键恢复把别的机器的 vpn-config.json 换进来时为 true）。
 * 读法与 initVpn 同口径（读不到 / 坏文件 / 解不开都按「没有存档节点」算）；只读比对、永不抛、绝不断开正在用的连接。
 */
export function vpnConfigDiffersOnDisk(): boolean {
  if (!configFile) return false;
  let uri = '';
  try {
    const j = JSON.parse(fs.readFileSync(configFile, 'utf8')) as { uri?: string; uriEncrypted?: string };
    if (j.uriEncrypted) {
      try {
        uri = (activeVault()?.decrypt(j.uriEncrypted) ?? '').trim();
      } catch {
        uri = '';
      }
    } else {
      uri = (j.uri || '').trim();
    }
  } catch {
    uri = '';
  }
  return uri !== savedUri;
}

/**
 * 一键恢复 / 交接包落位后的热加载登记项（2026-09-15）：代理与 VPN 节点**运行中不当场切换**——
 * 硬切会掐断正在用的出海通道，比重启一次更伤。所以这里只比对：盘上换了就抛人话，让回执如实说「重启一次即生效」，
 * 不再像从前那样静默不生效、却报「已热加载·无需重启」。
 */
export function networkConfigInvalidator(): { name: string; run: () => void } {
  return {
    name: '网络代理与 VPN 节点',
    run: () => {
      if (proxyConfigDiffersOnDisk() || vpnConfigDiffersOnDisk()) {
        throw new Error('备份里的代理 / VPN 节点设置已落盘，运行中的连接不当场切换（免得掐断正在用的出海通道），重启一次即生效');
      }
    },
  };
}

export function vpnStatus(): { connected: boolean; name?: string; server?: string; loopback?: string; at?: number; lastError?: string; traffic?: { up: number; down: number }; sysProxy?: boolean; sysProxyNote?: string; sysProxyStuck?: boolean; savedName?: string } {
  if (!session) {
    // 未连接但有存档节点：告诉界面「可一键重连」（Karing 式随时开关不用重配）
    let savedName: string | undefined;
    if (savedUri) {
      const p = parseVlessUri(savedUri);
      savedName = p.ok ? p.config.name : undefined;
    }
    const error = stuckNote || lastError; // 断开了、系统代理却没还原：浏览器会打不开网页，先说这个
    // sysProxyStuck：系统代理还等着还原。界面据此给「重试还原」，不去认提示里的文字
    return { connected: false, sysProxy: takeover.active, ...(takeover.needsRestore ? { sysProxyStuck: true } : {}), ...(savedName ? { savedName } : {}), ...(error ? { lastError: error } : {}) };
  }
  return {
    connected: true,
    name: session.config.name,
    server: `${session.config.host}:${session.config.port}`,
    loopback: `http://127.0.0.1:${session.bridge.port}`,
    at: session.at,
    traffic: session.bridge.stats(),
    sysProxy: takeover.active,
    ...(sysProxyNote ? { sysProxyNote } : {}),
    ...(lastNodeProbe ? { nodeProbe: lastNodeProbe } : {}),
  };
}

/** 起桥 + 登记连接（不含整机出海）。调用前旧桥必须已拆，固定口才空得出来。 */
async function openSession(uri: string, config: VlessConfig): Promise<VpnSession> {
  // 固定回环口（2026-09-02 真机血泪：随机口一重启/崩溃，系统代理指着的旧口就死、浏览器全网打不开）——
  // 钉死 17890：重启/崩溃复活后端口不变，浏览器不用追；被占才回退随机口并同步代理设置。
  // 仅连接节点时加载桥接代码和 IP 段表。读取已保存的节点名称只需配置解析器。
  const { startVlessBridge } = await import('./vless.js');
  const bridge = await startVlessBridge(config, VPN_BRIDGE_PORT);
  const cur = getUiProxy();
  if (!isOurLoopback(cur)) uiProxyBefore = cur; // 管理员自己填的代理先记下，断开后还给他
  loopback = `http://127.0.0.1:${bridge.port}`;
  const opened: VpnSession = { config, uri, bridge, at: Date.now() };
  session = opened;
  startNodePatrol(); // T42：节点质量巡检随连接启动（每 5 分钟探活，坏了主动告警）
  setUiProxy(`http://127.0.0.1:${bridge.port}`);
  notifyProxyChanged(); // ★T143：重连同一个桥口时代理字符串没变、setUiProxy 不会自触发——这里显式补一次，让「代理通了」的补做立刻跑
  // 整机出海随 VPN 连接自动生效（用户 2026-09-02「VPN 一开整机就走 VPN，没必要再单独开关」）；
  // 断开自动还原。云端（公开模式）不写服务器系统代理。
  sysProxyNote = '';
  if (!takeoverForbidden()) {
    try {
      await switchSystemProxy(true);
    } catch (e) {
      sysProxyNote = `浏览器等其他软件还没走 VPN：${(e as Error).message}`;
      log.warn(`整机出海自动开启失败：${(e as Error).message}`);
    }
  }
  return opened;
}

export function connectVpn(uri: string, silent = false): Promise<void> {
  return exclusive(async () => {
    // 先看懂新配置再动旧连接（2026-12-23 修）：粘错一次就把正在用的连接断掉、在途的海外请求也跟着掐断，不该是这个代价。
    const p = parseVlessUri(uri);
    if (!p.ok) throw new Error(p.error);
    const old = session;
    await closeSession(); // 换节点/重连：先拆旧桥（整机出海开着会先还原，连上后自动再开）
    let cur: VpnSession;
    try {
      cur = await openSession(uri.trim(), p.config);
    } catch (e) {
      if (!old) throw e;
      const back = await openSession(old.uri, old.config).then(() => true, () => false);
      throw new Error(`${(e as Error).message}（${back ? `已接回原来的节点 ${old.config.name}` : `原来的节点 ${old.config.name} 也断开了，请重新连接`}）`);
    }
    savedUri = cur.uri; // 存档（断开不丢，随时一键重连）
    persist();
    lastError = '';
    if (!silent) log.info(`VPN 已连接：${cur.config.name}（${cur.config.host}:${cur.config.port}）·回环代理 127.0.0.1:${cur.bridge.port}`);
  });
}

/** 还原系统代理；上一次断开、这次启动时没还原成的，也在这里再试。没还原成也照样往下拆桥，但要让人知道。 */
async function restoreSysProxy(announceWaitMs = 0): Promise<void> {
  stopSysProxyWatchdog();
  sysProxyNote = '';
  if (!takeover.needsRestore) return;
  try {
    await takeover.disable(announceWaitMs);
    clearStuckProxy();
  } catch (e) {
    reportStuckProxy((e as Error).message);
  }
}

async function closeSession(): Promise<void> {
  if (!session) {
    const stuck = takeover.needsRestore;
    await restoreSysProxy(); // 上次断开、或这次启动时没还原成：再点一次就再试一次
    if (stuck) rereadSystemProxy(); // 之前可能读到过那个死口
    return;
  }
  const { bridge, config: { name } } = session;
  stopNodePatrol();
  await restoreSysProxy();
  try {
    await bridge.close();
  } catch { /* 拆桥失败也照清 */ }
  session = null;
  resetUiProxy();
  persist(); // 只记状态（savedUri 保留——断开≠删配置）
  log.info(`VPN 已断开：${name}（配置已保留，可随时一键重连）`);
}

export function disconnectVpn(): Promise<void> {
  return exclusive(closeSession);
}

/** 退出前最多等这么久，让「代理设置变了」的通知发完。关停总共只有 5 秒（index.ts 的兜底闹钟），要给后面的会话落盘留时间。 */
const EXIT_ANNOUNCE_WAIT_MS = 3_000;

// 后端有序退出（停止、一键重启、升级、Ctrl+C）时还原系统代理并拆桥（2026-12-23 修：原先没有这一步，
// 开着 VPN 点「停止」，系统代理就留在一个没人听的口上，整台机器打不开网页）。
// 不改存档：界面上的节点和偏好都照旧。来不及走到这里的退出由 sysproxy-takeover 的退出钩子和启动补还原兜住。
registerScope('vpn').track(() => exclusive(async () => {
  stopNodePatrol();
  await restoreSysProxy(EXIT_ANNOUNCE_WAIT_MS);
  await session?.bridge.close();
  session = null;
}));

/** 一键重连存档节点（Karing 式随时开关不用重配）。 */
export async function reconnectVpn(): Promise<void> {
  if (!savedUri) throw new Error('没有已保存的 VPN 节点——请先扫码或粘贴配置');
  await connectVpn(savedUri);
}

// —— 整机出海（用户 2026-09-02「浏览器里 google/chatgpt 打不开」）：
// 内置 VPN 桥默认只给 OwlAgent 自己用；开「整机也走 VPN」＝把系统代理指到回环桥，浏览器等所有软件都经它出海。
// 开前记录系统代理原样，断开/关闭/退出时还原。改不了的机器（macOS 非管理员账号、KDE 等桌面）如实报原因和手填办法。 ——
async function switchSystemProxy(on: boolean): Promise<void> {
  if (on) {
    const forbidden = takeoverForbidden();
    if (forbidden) throw new Error(forbidden);
    if (!session) throw new Error('VPN 未连接——先连接 VPN 再开整机出海');
    try {
      await takeover.enable(session.bridge.port);
    } catch (e) {
      if (takeover.active) throw e; // 本来就开着、这次没改成：原来那份还在管着
      stopSysProxyWatchdog();
      if (takeover.needsRestore) reportStuckProxy(takeover.stuckReason); // 改了一半、退也没退回去
      throw e;
    }
    sysProxyNote = '';
    clearStuckProxy();
    startSysProxyWatchdog();
    log.info(`整机出海已开：系统代理 → 127.0.0.1:${session.bridge.port}`);
  } else {
    // 关和还原从不拦：已经改过的必须还得回去（哪怕 VPN 已经断开、或者后来改成了不许开）
    if (!session && !takeover.needsRestore) throw new Error('VPN 未连接——先连接 VPN 再开整机出海');
    stopSysProxyWatchdog();
    try {
      await takeover.disable();
    } catch (e) {
      reportStuckProxy((e as Error).message);
      throw e;
    }
    clearStuckProxy();
    log.info('整机出海已关：系统代理已还原');
  }
}

/** 开/关整机出海。开＝记下原系统代理→指向回环桥；关＝原样还原。 */
export function setVpnSystemProxy(on: boolean): Promise<void> {
  return exclusive(async () => {
    await switchSystemProxy(on);
    persist();
  });
}

/**
 * 连通性真探针（用户 2026-09-02「怎么看 VPN 是否连通了」）：
 * 经回环桥真发一次海外请求（绝对形式 GET http://httpbin.org/ip——纯 HTTP 无需 TLS、无密钥），
 * 拿到出口 IP 与耗时即证明「桥→VLESS 服务器→海外」全链通。未连接/桥死/超时/节点出口被拦都如实报原因。
 */
export function probeVpn(timeoutMs = 15000): Promise<{ ok: true; exitIp: string; ms: number } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    if (!session) { resolve({ ok: false, error: 'VPN 未连接——请先在「使用体验 → VPN 直连」连接' }); return; }
    const t0 = Date.now();
    const port = session.bridge.port;
    const sock = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (r: { ok: true; exitIp: string; ms: number } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* */ }
      resolve(r);
    };
    sock.setTimeout(timeoutMs, () => done({ ok: false, error: '测试超时——节点可能不通或太慢' }));
    sock.once('error', (e) => done({ ok: false, error: `连不上回环桥（${e.message}）——请重新连接 VPN` }));
    let buf = Buffer.alloc(0);
    sock.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      const text = buf.toString('latin1');
      const headEnd = text.indexOf('\r\n\r\n');
      if (headEnd === -1) return;
      const statusLine = text.slice(0, text.indexOf('\r\n'));
      if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
        done({ ok: false, error: `海外站点经节点访问被拒（${statusLine}）——节点出口可能被拦，换个节点试试` });
        return;
      }
      const m = text.slice(headEnd + 4).match(/"origin"\s*:\s*"([\d.]+)/);
      if (m) {
        done({ ok: true, exitIp: m[1], ms: Date.now() - t0 });
      } else if (/\r\n0\r\n|\s0\r\n\r\n/.test(text) || text.endsWith('}')) {
        // 分块编码收完或 JSON 已完整但没匹配到 origin——如实说
        done({ ok: false, error: '隧道通了但没拿到出口 IP（响应异常）' });
      }
      // 否则继续等剩余数据
    });
    sock.once('close', () => {
      if (!settled) {
        const text = buf.toString('latin1');
        const m = text.match(/"origin"\s*:\s*"([\d.]+)/);
        if (m) done({ ok: true, exitIp: m[1], ms: Date.now() - t0 });
        else done({ ok: false, error: '连接中断，没拿到完整响应——节点可能不稳定' });
      }
    });
    sock.once('connect', () => {
      sock.write('GET http://httpbin.org/ip HTTP/1.1\r\nHost: httpbin.org\r\nConnection: close\r\nUser-Agent: OwlAgent-VPN-Probe\r\n\r\n');
    });
  });
}
