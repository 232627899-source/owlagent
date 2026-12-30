/**
 * 改系统代理（「整机出海」用）的平台实现（2026-12-23 跨平台版，Windows 那份从 net/vpn.ts 原样搬来）。
 *
 * 每个系统只实现三件事：读出现在的设置、指到本机某个端口、按读出来的样子还原。什么时候开、什么时候还原、
 * 崩溃后怎么补还原，由 net/sysproxy-takeover.ts 统一管，三个系统走同一套。
 *
 *  · Windows：注册表 Internet Settings，改完广播一次，正在运行的浏览器才会重读；
 *  · macOS：networksetup 按「网络服务」设。只改当前在用的那一个；系统会自己通知各个软件；
 *    普通（非管理员）账号会被系统拒绝，这时如实说清并给出手填的办法，不去弹窗要密码——
 *    要来的授权管不到退出和崩溃时的还原，反而会把一个失效的代理留在系统里；
 *  · Linux：GNOME 一系的 gsettings。KDE 等别的桌面不读这份设置，改了也不生效，所以直接说明要手填，不假装已开。
 */
import { isLoopbackHost } from '../../config/startup-policy.js';
import { isKdeDesktop, regValue } from './system-proxy.js';
import { systemRunner, type ToolResult, type ToolRunner } from './run-tool.js';

export interface ProxyCommand {
  file: string;
  args: string[];
  /** 这一条没做成，后面的就不能做。比如代理没关掉就写回原来的地址，等于替用户把那个地址打开了；地址没写进去就打开，也是一样。 */
  must?: boolean;
}

/**
 * 我们动手动到哪了。有的样子，停在半路和用户自己改的一模一样，只能靠这份记录分。最要紧的是 macOS：写回地址时系统会顺带打开，
 * 「原来存着地址、没打开」的，停在这一步和用户自己重新打开它，现状没有区别。
 * 没有这份记录＝接管早就做完了、还没开始还原：这时候只要不是我们写的值，就一定是用户自己设的。
 */
export interface OurTrace<S = unknown> {
  /** 正在接管，命令还没发完。 */
  half?: boolean;
  /** 正在还原，命令还没发完。 */
  undo?: boolean;
  /** 我们最后一次看到的样子（动手之前读的，或者没做成之后读的）。现在还是这样，就说明没有别人动过。 */
  left?: S | null;
}

/** S＝该系统的「现状」，可以直接存成 JSON，原样拿回来就能还原。 */
export interface SystemProxyControl<S = unknown> {
  /** 这台机器不能自动改时的原因（人话）；null＝能。 */
  unavailable(): string | null;
  /** 看过现状之后不能接管的原因（改了就没法原样还原）；null＝能。 */
  refuse(state: S): string | null;
  /** 读现状。also＝之前改过的那份：macOS 上换了网卡时，把改过的旧网卡也一并读出来。 */
  read(also?: S | null): Promise<S>;
  /** 同步读一次 prev 涉及的那几处（进程正在退出、等不了异步时用）；读不出返回 null。 */
  readSync(prev: S): S | null;
  /** 现状是不是已经全部指着 127.0.0.1:port。 */
  pointsAt(state: S, port: number): boolean;
  /** 现状里是不是有任何一处开着、且指着 127.0.0.1:port。 */
  touches(state: S, port: number): boolean;
  /** 把之前没记过原样的那部分补进 prev（macOS 换到了另一张网卡，Windows 新冒出来的自动配置脚本）；没有新的就原样返回。 */
  merge(prev: S, state: S): S;
  applyCommands(state: S, port: number): ProxyCommand[];
  /**
   * 现在着手还原的话，做完应当是什么样。逐项看，判据三个系统一致：
   *  · 地址还是我们写的：换回 prev 里的地址；现在关着的就让它关着（用户自己关的），不替他打开；
   *  · 原来存着地址、没打开，现在同一个地址开着：trace 说得清是我们停在半路的才关掉，否则就是用户自己打开的，不动；
   *  · 其余的是用户自己改的，不动。
   * 再次接管时也拿它当原样：用户后来自己设的那几项要记进去，不能照旧存档把它盖掉。
   */
  settle(prev: S, ownPorts: readonly number[], now: S, trace?: OurTrace<S>): S;
  /**
   * 改成 to 还差哪些命令；空＝已经是了。不给 now（现状）就全部写回。
   * to 里指着 ownPorts（我们自己的口）的那些不算原样，一律改成关闭；原来没有地址的写不回空值，关掉即可。
   * now 里还指着我们的口、to 却没记过的（接管期间换上的网卡），没有原样可还，也要关掉。
   */
  restoreCommands(to: S, ownPorts: readonly number[], now?: S): ProxyCommand[];
  /** 把 state 里指着 ownPorts 的关掉、其余不动——没有存档可用时的还原办法。 */
  offCommands(state: S, ownPorts: readonly number[]): ProxyCommand[];
  /** 自动配置脚本的地址。接管时会把它从系统里删掉的才有这一项（Windows）：地址只剩存档里那一份，丢之前得先说出来。 */
  scriptUrl?(state: S): string | null;
  /** 存档读回来先核对形状；不像就返回 null（按没有存档处理）。 */
  revive(raw: unknown): S | null;
  /** 命令失败时的人话；null＝这条失败不算数（比如那张网卡已经拔掉了）。 */
  explain(cmd: ProxyCommand, r: ToolResult): string | null;
  /** 只起一个进程的快速核对：已经全部指着 port 就给 true（值守每 20 秒一次，不必每次都逐项读）。 */
  glance?(port: number): Promise<boolean>;
  /** 改完后要发的通知（不等它、失败也不影响结果）。 */
  announce?: ProxyCommand;
}

const LOOPBACK = '127.0.0.1';
export const manualHint = (port: number): string => `HTTP 和 HTTPS 代理都填 ${LOOPBACK}、端口 ${port}`;

function firstLine(r: ToolResult): string {
  const text = `${r.stderr}\n${r.stdout}`.trim();
  return r.timedOut ? '命令超时' : text.split('\n')[0]?.trim() || `退出码 ${r.code}`;
}

// ── Windows ────────────────────────────────────────────────────────────────

export interface WinProxyState {
  enable: string | null;
  server: string | null;
  /** 自动配置脚本的地址。有它时浏览器优先听它的，所以接管期间要先删掉、还原时再写回。 */
  auto: string | null;
}

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** 脚本是不是从本机取的：多半是别的代理软件临时设的，软件一退出，这个地址就没人听了。 */
function isLocalScript(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

function winControl(runner: ToolRunner): SystemProxyControl<WinProxyState> {
  const add = (name: string, type: string, value: string): ProxyCommand => ({ file: 'reg', args: ['add', REG_KEY, '/v', name, '/t', type, '/d', value, '/f'], must: true });
  /** 写回自动配置脚本。不标 must：它没写成，也得接着把指着我们那个口的代理关掉，否则整台机器都上不了网。 */
  const addAuto = (url: string): ProxyCommand => ({ ...add('AutoConfigURL', 'REG_SZ', url), must: false });
  const at = (s: WinProxyState, port: number): boolean => s.enable === '0x1' && s.server === `${LOOPBACK}:${port}`;
  const isOwn = (server: string | null, ownPorts: readonly number[]): boolean => ownPorts.some((p) => server === `${LOOPBACK}:${p}`);
  // 广播「代理设置已变」给正在运行的浏览器（2026-09-02 真机坑：reg add 只改注册表、不发通知，正在运行的浏览器还捏着旧代理）。
  // 调 wininet InternetSetOption(SETTINGS_CHANGED + REFRESH)，浏览器收到立即重读系统代理，从此开关即开即用。
  const script = '$s=\'[DllImport("wininet.dll",SetLastError=true)] public static extern bool InternetSetOption(System.IntPtr h,int o,System.IntPtr b,int l);\';'
    + '$t=Add-Type -Namespace OwlVpn -Name WinInet -MemberDefinition $s -PassThru;'
    + '$t::InternetSetOption([System.IntPtr]::Zero,39,[System.IntPtr]::Zero,0)|Out-Null;'
    + '$t::InternetSetOption([System.IntPtr]::Zero,37,[System.IntPtr]::Zero,0)|Out-Null';
  const query = ['query', REG_KEY];
  /**
   * 命令没跑完（超时、没起来）返回 null，不等于没配过代理：当成没配过，接管会记错原样，启动补还原会把唯一的存档当成没用的删掉。
   * touched＝我们改过这里：这一处注册表一定在，命令报错就是没读出来，同样不能当成没配过。
   */
  const parse = (r: ToolResult, touched: boolean): WinProxyState | null => (r.code === null || (touched && r.code !== 0) ? null : {
    // 命令跑完了、里面没有这几项＝没配过代理
    enable: regValue(r.stdout, 'ProxyEnable', 'REG_DWORD'),
    server: regValue(r.stdout, 'ProxyServer', 'REG_SZ'),
    auto: regValue(r.stdout, 'AutoConfigURL', 'REG_SZ'),
  });
  /** 「原样」若就是我们自己的桥口（上次开启留下的 / 固定口），还原＝关掉，绝不能把死桥口写回去。 */
  const original = (s: WinProxyState, ownPorts: readonly number[]): { server: string | null; on: boolean } => {
    const server = s.server && !isOwn(s.server, ownPorts) ? s.server : null;
    return { server, on: !!server && s.enable === '0x1' };
  };
  return {
    unavailable: () => null,
    refuse: () => null,
    async read(also) {
      const r = await runner.run('reg', query, { timeoutMs: 10_000 });
      const state = parse(r, !!also);
      if (!state) throw new Error(`读不出系统代理设置（reg query：${firstLine(r)}）`);
      return state;
    },
    readSync: () => parse(runner.runSync('reg', query, { timeoutMs: 3_000 }), true),
    pointsAt: (s, port) => at(s, port) && !s.auto,
    touches: at,
    // 接管期间冒出来的自动配置脚本（公司策略下发、用户新设的）也会被删掉，先把它记成要还原的那一个，免得地址丢了找不回来。
    // 别的代理软件临时设的不能挤掉原来的：它一退出，写回去的就是个死地址
    merge(prev, { auto }) {
      if (!auto || auto === prev.auto || (prev.auto && isLocalScript(auto) && !isLocalScript(prev.auto))) return prev;
      return { ...prev, auto };
    },
    scriptUrl: (s) => s.auto,
    applyCommands: (s, port) => [
      add('ProxyServer', 'REG_SZ', `${LOOPBACK}:${port}`), add('ProxyEnable', 'REG_DWORD', '1'),
      ...(s.auto ? [{ file: 'reg', args: ['delete', REG_KEY, '/v', 'AutoConfigURL', '/f'] }] : []),
    ],
    settle(prev, ownPorts, now) {
      const { server, on } = original(prev, ownPorts);
      // 先写地址再打开、先关再写地址，哪条没做成就停在哪：所以地址不是我们的，就一定是用户自己设的，或者已经还原好了
      if (!isOwn(now.server, ownPorts)) {
        // 自动配置脚本是另外一条命令，可能单独没写成，要接着写；用户自己开了别的代理的不写，写了浏览器就不听他设的了
        const theirs = now.enable === '0x1' && !(on && now.server === server);
        return theirs || now.auto || !prev.auto ? now : { ...now, auto: prev.auto };
      }
      return { server, enable: on && now.enable === '0x1' ? '0x1' : '0x0', auto: now.auto ?? prev.auto };
    },
    restoreCommands(to, ownPorts, now) {
      const { server, on } = original(to, ownPorts);
      const wantOn = to.enable === '0x1' && !isOwn(to.server, ownPorts);
      // 自动配置脚本要最先写回：放在后面，中途断电、用户又换了代理的，它就再也写不回来
      const auto = to.auto && now?.auto !== to.auto ? [addAuto(to.auto)] : [];
      if (now && (now.enable === '0x1') === wantOn && (server === null || now.server === server)) return auto;
      if (server && on) return [...auto, add('ProxyServer', 'REG_SZ', server), add('ProxyEnable', 'REG_DWORD', '1')];
      return [...auto, add('ProxyEnable', 'REG_DWORD', '0'), ...(server ? [add('ProxyServer', 'REG_SZ', server)] : [])];
    },
    offCommands: (state, ownPorts) => (ownPorts.some((p) => at(state, p)) ? [add('ProxyEnable', 'REG_DWORD', '0')] : []),
    revive(raw) {
      const s = raw as Partial<WinProxyState> | null;
      const ok = (v: unknown): v is string | null => v === null || typeof v === 'string';
      const auto = s?.auto ?? null; // 早先的存档没有这一项
      return s && typeof s === 'object' && ok(s.enable) && ok(s.server) && ok(auto) ? { enable: s.enable, server: s.server, auto } : null;
    },
    // 要删的那一项刚好已经不在了：结果就是想要的，不算没做成
    explain: (c, r) => (c.args[0] === 'delete' && /unable to find|找不到/i.test(`${r.stderr}\n${r.stdout}`) ? null : `注册表操作失败：${firstLine(r)}`),
    announce: { file: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', script] },
  };
}

// ── macOS ──────────────────────────────────────────────────────────────────

interface MacProxyEntry {
  on: boolean;
  server: string;
  port: number;
}
export interface MacServiceState {
  name: string;
  web: MacProxyEntry;
  secure: MacProxyEntry;
  /** 开着的代理带账号口令：系统不给读口令，改了就还原不了。 */
  auth: boolean;
  /** 自动配置脚本开着时，浏览器优先听它的，所以接管期间要先关掉、还原时再打开。 */
  autoOn: boolean;
}
export interface MacProxyState {
  services: MacServiceState[];
}

const NETWORKSETUP = '/usr/sbin/networksetup';
/** 要改的那张网卡已经拔掉、删掉时 networksetup 的说法。 */
const SERVICE_GONE = /not a recognized network service|Unable to find item in network database/i;

/** 解析 networksetup -listnetworkserviceorder：网络服务名 → 网卡设备名（停用的带星号，不要）。 */
export function parseServiceOrder(out: string): Array<{ name: string; device: string }> {
  const list: Array<{ name: string; device: string }> = [];
  const lines = out.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const head = /^\(\d+\) (.+)$/.exec(lines[i].trimEnd());
    const dev = /^\(Hardware Port: .*, Device: ([^)]*)\)$/.exec((lines[i + 1] || '').trimEnd());
    if (head && dev) list.push({ name: head[1], device: dev[1] });
  }
  return list;
}

/** 解析 networksetup -getwebproxy / -getsecurewebproxy；认不出返回 null（绝不当成「没开」）。 */
export function parseMacProxy(out: string): (MacProxyEntry & { auth: boolean }) | null {
  const f = (k: string): string | undefined => new RegExp(`^${k}: ?(.*)$`, 'm').exec(out)?.[1]?.trim();
  const on = f('Enabled');
  if (on !== 'Yes' && on !== 'No') return null;
  return { on: on === 'Yes', server: f('Server') || '', port: Number(f('Port')) || 0, auth: f('Authenticated Proxy Enabled') === '1' };
}

function macControl(runner: ToolRunner): SystemProxyControl<MacProxyState> {
  const get = async (args: string[]): Promise<string> => {
    const r = await runner.run(NETWORKSETUP, args);
    if (r.code !== 0) throw new Error(`读不出系统代理设置（networksetup ${args[0]}：${firstLine(r)}）`);
    return r.stdout;
  };
  const cmd = (...args: string[]): ProxyCommand => ({ file: NETWORKSETUP, args });
  const at = (e: MacProxyEntry, port: number): boolean => e.on && e.server === LOOPBACK && e.port === port;

  /** 三条查询命令的输出 → 这张网卡的代理设置；认不出返回 null。 */
  function toService(name: string, webText: string, secureText: string, autoText: string): MacServiceState | null {
    const web = parseMacProxy(webText);
    const secure = parseMacProxy(secureText);
    if (!web || !secure) return null;
    const entry = ({ on, server, port }: MacProxyEntry): MacProxyEntry => ({ on, server, port });
    return { name, web: entry(web), secure: entry(secure), auth: (web.on && web.auth) || (secure.on && secure.auth), autoOn: /^Enabled: Yes$/m.test(autoText) };
  }

  async function readService(name: string): Promise<MacServiceState> {
    const s = toService(name, await get(['-getwebproxy', name]), await get(['-getsecurewebproxy', name]), await get(['-getautoproxyurl', name]));
    if (!s) throw new Error(`读不懂「${name}」的代理设置，没有改动`);
    return s;
  }

  const offCommands = (services: MacServiceState[], ownPorts: readonly number[]): ProxyCommand[] =>
    services.flatMap((x) => [
      ...(ownPorts.some((p) => at(x.web, p)) ? [cmd('-setwebproxystate', x.name, 'off')] : []),
      ...(ownPorts.some((p) => at(x.secure, p)) ? [cmd('-setsecurewebproxystate', x.name, 'off')] : []),
    ]);

  /** 当前在用的网络服务。默认路由走的是虚拟网卡（别的 VPN）时对不上号，就把启用着的都算上。 */
  async function activeServices(): Promise<string[]> {
    const services = parseServiceOrder(await get(['-listnetworkserviceorder'])).filter((s) => s.device);
    const route = await runner.run('/sbin/route', ['-n', 'get', 'default']);
    const iface = /^\s*interface: (\S+)$/m.exec(route.stdout)?.[1];
    const active = services.filter((s) => s.device === iface);
    const names = (active.length ? active : services).map((s) => s.name);
    if (!names.length) throw new Error('没找到可用的网络服务，没有改动');
    return names;
  }

  const isOwn = (e: MacProxyEntry, ownPorts: readonly number[]): boolean => e.server === LOOPBACK && ownPorts.includes(e.port);
  /** 这一项有没有地址可写回：空的写不回空值、我们自己的口不能写回，这两种都是关掉即可。 */
  const hasAddress = (e: MacProxyEntry, ownPorts: readonly number[]): boolean => !!e.server && e.port > 0 && !isOwn(e, ownPorts);
  const same = (a: MacProxyEntry, b: MacProxyEntry): boolean => a.on === b.on && a.server === b.server && a.port === b.port;
  /** 这一项已经是 to 的样子了。 */
  const done = (cur: MacProxyEntry, to: MacProxyEntry, ownPorts: readonly number[]): boolean => same(cur, to) || (!hasAddress(to, ownPorts) && !cur.on);

  /** 一项（HTTP 或 HTTPS）还原完应当是什么样。by＝这是谁设的，自动配置脚本要不要重新打开看它。 */
  function settleEntry(was: MacProxyEntry, cur: MacProxyEntry, ownPorts: readonly number[], stoppedByUs: boolean): { to: MacProxyEntry; by: 'us' | 'user' } {
    const to = hasAddress(was, ownPorts) ? was : { on: false, server: '', port: 0 };
    if (isOwn(cur, ownPorts)) return { to: { ...to, on: to.on && cur.on }, by: to.on && !cur.on ? 'user' : 'us' };
    if (done(cur, to, ownPorts)) return { to: cur, by: 'us' };
    const reopened = cur.on && !to.on && cur.server === to.server && cur.port === to.port;
    return reopened && stoppedByUs ? { to, by: 'us' } : { to: cur, by: 'user' };
  }

  function settleService(x: MacServiceState, cur: MacServiceState, ownPorts: readonly number[], trace?: OurTrace<MacProxyState>): MacServiceState {
    const left = trace?.left?.services.find((s) => s.name === x.name);
    const still = (k: 'web' | 'secure'): boolean => !!left && same(cur[k], left[k]);
    // 写地址时系统会顺带打开，再关一次才算完，所以会停在「原来的地址、开着」。先 HTTP 后 HTTPS，同一时刻只会停在一项上：
    // 停在 HTTP 上时 HTTPS 还没动过，停在 HTTPS 上时 HTTP 已经弄好。对不上的，就是用户自己打开的。
    const web = settleEntry(x.web, cur.web, ownPorts, still('secure') && (!!trace?.undo || still('web')));
    const secure = settleEntry(x.secure, cur.secure, ownPorts, (still('web') && still('secure')) || (!!trace?.undo && web.by === 'us' && done(cur.web, web.to, ownPorts)));
    const byUser = web.by === 'user' || secure.by === 'user';
    return {
      name: x.name,
      web: web.to,
      secure: secure.to,
      auth: byUser && cur.auth,
      // 接管时关掉的自动配置脚本要重新打开；用户自己动过代理的那张网卡不替他开，开了浏览器就不听他设的代理了
      autoOn: cur.autoOn || (x.autoOn && !byUser),
    };
  }

  const restoreEntry = (name: string, kind: 'webproxy' | 'securewebproxy', e: MacProxyEntry, ownPorts: readonly number[]): ProxyCommand[] => {
    const real = hasAddress(e, ownPorts);
    // -set… 会顺带把它打开，所以原来是关着的要再关一次；原来是空的写不回空值，关掉即可
    return [...(real ? [cmd(`-set${kind}`, name, e.server, String(e.port))] : []), ...(real && e.on ? [] : [cmd(`-set${kind}state`, name, 'off')])];
  };

  return {
    unavailable: () => null,
    refuse(state) {
      const s = state.services.find((x) => x.auth);
      return s ? `「${s.name}」现在用的代理带账号口令，系统不让程序读出口令，改了就没法原样还原，所以没有动它` : null;
    },
    async read(also) {
      const names = await activeServices();
      const out: MacServiceState[] = [];
      for (const name of names) out.push(await readService(name));
      for (const s of also?.services ?? []) {
        if (names.includes(s.name)) continue;
        const extra = await readService(s.name).catch(() => null); // 那张网卡可能已经拔掉、删掉了
        if (extra) out.push(extra);
      }
      return { services: out };
    },
    readSync(prev) {
      const ask = (op: string, name: string): ToolResult => runner.runSync(NETWORKSETUP, [op, name], { timeoutMs: 3_000 });
      const out: MacServiceState[] = [];
      for (const { name } of prev.services) {
        const web = ask('-getwebproxy', name);
        if (SERVICE_GONE.test(`${web.stdout}\n${web.stderr}`)) continue;
        const secure = ask('-getsecurewebproxy', name);
        const s = web.code === 0 && secure.code === 0 ? toService(name, web.stdout, secure.stdout, ask('-getautoproxyurl', name).stdout) : null;
        if (!s) return null;
        out.push(s);
      }
      return { services: out };
    },
    async glance(port) {
      const r = await runner.run('/usr/sbin/scutil', ['--proxy']);
      const has = (k: string, v: string): boolean => new RegExp(`^ {2}${k} : ${v.replace(/\./g, '\\.')}$`, 'm').test(r.stdout);
      const both = ['HTTP', 'HTTPS'].every((k) => has(`${k}Enable`, '1') && has(`${k}Proxy`, LOOPBACK) && has(`${k}Port`, String(port)));
      return both && !has('ProxyAutoConfigEnable', '1');
    },
    pointsAt: (s, port) => s.services.length > 0 && s.services.every((x) => at(x.web, port) && at(x.secure, port) && !x.autoOn),
    touches: (s, port) => s.services.some((x) => at(x.web, port) || at(x.secure, port)),
    merge(prev, state) {
      const fresh = state.services.filter((s) => !prev.services.some((p) => p.name === s.name));
      return fresh.length ? { services: [...prev.services, ...fresh] } : prev;
    },
    applyCommands: (s, port) =>
      s.services.flatMap((x) => [
        cmd('-setwebproxy', x.name, LOOPBACK, String(port)),
        cmd('-setsecurewebproxy', x.name, LOOPBACK, String(port)),
        ...(x.autoOn ? [cmd('-setautoproxystate', x.name, 'off')] : []),
      ]),
    settle: (prev, ownPorts, now, trace) => ({
      services: prev.services.map((x) => { // 逐张网卡看：用户只改了其中一张，别的照样要还完整
        const cur = now.services.find((s) => s.name === x.name);
        return cur ? settleService(x, cur, ownPorts, trace) : x;
      }),
    }),
    restoreCommands: (to, ownPorts, now) => [
      ...to.services.flatMap((x) => {
        const cur = now?.services.find((s) => s.name === x.name);
        if (now && !cur) return []; // 那张网卡已经不在了
        return [
          ...(cur && done(cur.web, x.web, ownPorts) ? [] : restoreEntry(x.name, 'webproxy', x.web, ownPorts)),
          ...(cur && done(cur.secure, x.secure, ownPorts) ? [] : restoreEntry(x.name, 'securewebproxy', x.secure, ownPorts)),
          ...(x.autoOn && !cur?.autoOn ? [cmd('-setautoproxystate', x.name, 'on')] : []),
        ];
      }),
      ...offCommands((now?.services ?? []).filter((s) => !to.services.some((x) => x.name === s.name)), ownPorts),
    ],
    offCommands: (s, ownPorts) => offCommands(s.services, ownPorts),
    revive(raw) {
      const list = (raw as Partial<MacProxyState> | null)?.services;
      const entry = (e: unknown): e is MacProxyEntry => {
        const x = e as Partial<MacProxyEntry> | null;
        return !!x && typeof x.on === 'boolean' && typeof x.server === 'string' && Number.isInteger(x.port);
      };
      if (!Array.isArray(list) || !list.length) return null;
      return list.every((s) => s && typeof s.name === 'string' && s.name && entry(s.web) && entry(s.secure) && typeof s.autoOn === 'boolean' && typeof s.auth === 'boolean') ? { services: list } : null;
    },
    explain(c, r) {
      const text = `${r.stdout}\n${r.stderr}`;
      if (SERVICE_GONE.test(text)) return null; // 那张网卡已经不在了
      if (/admin privileges|AuthorizationCreate|not authorized|permission/i.test(text)) {
        return '当前登录的账号不是管理员，macOS 不允许程序改系统代理';
      }
      return `系统拒绝了代理设置（networksetup ${c.args[0]}：${firstLine(r)}）`;
    },
  };
}

// ── Linux（GNOME 一系） ─────────────────────────────────────────────────────

/** 键＝「子表/键名」，值＝gsettings 打出来的原文（带引号），原文写回去就是原样。 */
export type LinuxProxyState = Record<string, string>;

const SCHEMA = 'org.gnome.system.proxy';
const AUTH = 'http/use-authentication';
const LINUX_KEYS = ['mode', 'http/host', 'http/port', 'https/host', 'https/port', AUTH] as const;
const SUBS = ['http', 'https'] as const;
/** 真的会照这份设置走代理的桌面。Xfce、LXQt 等也可能装着 gsettings，但它们的软件不读，改了等于没改。 */
const GSETTINGS_DESKTOPS = /(^|:)(gnome|gnome-classic|unity|x-cinnamon|cinnamon|pantheon|deepin|ukui|budgie|mate|ubuntu)(:|$)/i;

export function parseGsettingsState(out: string): LinuxProxyState {
  const state: LinuxProxyState = {};
  for (const line of out.split('\n')) {
    const m = /^org\.gnome\.system\.proxy(?:\.([a-z]+))? ([a-z-]+) (.+)$/.exec(line.trim());
    const key = m ? (m[1] ? `${m[1]}/${m[2]}` : m[2]) : '';
    if (m && (LINUX_KEYS as readonly string[]).includes(key)) state[key] = m[3];
  }
  return state;
}

function linuxControl(runner: ToolRunner, env: NodeJS.ProcessEnv): SystemProxyControl<LinuxProxyState> {
  const set = (key: string, value: string): ProxyCommand => {
    const [sub, name] = key.includes('/') ? key.split('/') : ['', key];
    return { file: 'gsettings', args: ['set', sub ? `${SCHEMA}.${sub}` : SCHEMA, name, value] };
  };
  const host = `'${LOOPBACK}'`;
  const MANUAL = "'manual'";
  /** 读全了才算数：缺了关键的几项（命令失败、没有这份设置）返回 null。 */
  const complete = (r: ToolResult): LinuxProxyState | null => {
    const state = parseGsettingsState(r.stdout);
    return r.code === 0 && state.mode && state['http/host'] && state['https/host'] ? state : null;
  };
  const entryAt = (s: LinuxProxyState, sub: string, port: number): boolean => s.mode === MANUAL && s[`${sub}/host`] === host && s[`${sub}/port`] === String(port);
  const isOwn = (port: string | undefined, ownPorts: readonly number[]): boolean => ownPorts.some((p) => port === String(p));
  /** 原样里能写回的部分：指着我们自己的口的那几项去掉；手动代理本来就是指着我们的，按关闭算。 */
  function original(prev: LinuxProxyState, ownPorts: readonly number[]): LinuxProxyState {
    const own = SUBS.filter((sub) => prev[`${sub}/host`] === host && isOwn(prev[`${sub}/port`], ownPorts));
    const kept = LINUX_KEYS.filter((k) => k !== 'mode' && prev[k] !== undefined && !own.some((sub) => k.startsWith(`${sub}/`)));
    return { mode: own.length && prev.mode === MANUAL ? "'none'" : prev.mode, ...Object.fromEntries(kept.map((k) => [k, prev[k]])) };
  }
  /**
   * 这个地址是谁写的：'us'＝我们写的（包括停在半路、只写了一半的），'user'＝用户自己设的，null＝已经是原样，或者没填地址。
   * 开关是 HTTP 和 HTTPS 共用的，接管时最后才打开、还原时最先关掉，哪条没做成就停在哪。所以原来没打开、现在开着、
   * 地址又是原样的，一定是用户自己打开的。
   */
  function writer(sub: 'http' | 'https', prev: LinuxProxyState, now: LinuxProxyState, ownPorts: readonly number[], trace: { half: boolean; still: boolean }): 'us' | 'user' | null {
    const [h, p, h0, p0] = [now[`${sub}/host`], now[`${sub}/port`], prev[`${sub}/host`], prev[`${sub}/port`]];
    if (isOwn(p, ownPorts) && (h === host || h === h0)) return 'us';
    if (h === h0 && p === p0) {
      if (now.mode === MANUAL && prev.mode !== MANUAL) return h === "''" ? null : 'user';
      return sub === 'http' && prev[AUTH] === 'true' && now[AUTH] === 'false' ? 'us' : null; // 账号口令的开关排在最后写回
    }
    if (h === host && (trace.still || (trace.half && p === p0))) return 'us'; // 接管时先写地址、再写端口，最后才打开
    return h === "''" ? null : 'user';
  }
  return {
    unavailable() {
      if (isKdeDesktop(env)) return '这个桌面环境（KDE）不能由程序自动改系统代理';
      if (!GSETTINGS_DESKTOPS.test(env.XDG_CURRENT_DESKTOP || '')) {
        return env.DISPLAY || env.WAYLAND_DISPLAY ? '这个桌面环境没有程序能改的系统代理设置' : '没有检测到图形桌面，改不了系统代理';
      }
      return null;
    },
    refuse: () => null,
    async read() {
      const r = await runner.run('gsettings', ['list-recursively', SCHEMA]);
      if (r.missing) throw new Error('这台机器没有 gsettings 命令，改不了系统代理');
      const state = complete(r);
      if (!state) throw new Error(`读不出系统代理设置（gsettings：${firstLine(r)}）`);
      return state;
    },
    readSync: () => complete(runner.runSync('gsettings', ['list-recursively', SCHEMA], { timeoutMs: 3_000 })),
    pointsAt: (s, port) => entryAt(s, 'http', port) && entryAt(s, 'https', port),
    touches: (s, port) => entryAt(s, 'http', port) || entryAt(s, 'https', port),
    merge: (prev) => prev,
    applyCommands: (s, port) => [
      set('http/host', host),
      set('http/port', String(port)),
      set('https/host', host),
      set('https/port', String(port)),
      ...(s[AUTH] === 'true' ? [set(AUTH, 'false')] : []),
      set('mode', MANUAL),
    ].map((c) => ({ ...c, must: true })),
    settle(prev, ownPorts, now, trace) {
      const was = original(prev, ownPorts);
      const left = trace?.left;
      const on = now.mode === MANUAL;
      const seen = { half: !!trace?.half && (!on || prev.mode === MANUAL), still: !!left && LINUX_KEYS.every((k) => k === 'mode' || left[k] === now[k]) };
      const by = SUBS.map((sub) => writer(sub, prev, now, ownPorts, seen));
      const mine = SUBS.filter((_, i) => by[i] === 'us');
      if (!mine.length) return now;
      if (!by.includes('user')) return { ...now, ...was, mode: on ? was.mode : now.mode };
      // 有一个地址是用户自己设的：只收拾我们写的那个，开关不动。原来没打开的地址不能跟着生效，清空即可
      const to: LinuxProxyState = { ...now };
      for (const sub of mine) {
        if (on && was.mode !== MANUAL) to[`${sub}/host`] = "''";
        else for (const k of LINUX_KEYS) if (k.startsWith(`${sub}/`) && was[k] !== undefined) to[k] = was[k];
      }
      return to;
    },
    restoreCommands(to, ownPorts, now) {
      const goal = original(to, ownPorts);
      const values = LINUX_KEYS.filter((k) => k !== 'mode' && goal[k] !== undefined && now?.[k] !== goal[k]).map((k) => set(k, goal[k]));
      const mode = now?.mode === goal.mode ? [] : [{ ...set('mode', goal.mode), must: true }];
      // 要关的先关，免得逐项写回的空当里浏览器撞上半新半旧的地址；要开的最后开
      return goal.mode === MANUAL ? [...values, ...mode] : [...mode, ...values];
    },
    offCommands: (s, ownPorts) => (ownPorts.some((p) => entryAt(s, 'http', p) || entryAt(s, 'https', p)) ? [set('mode', "'none'")] : []),
    revive(raw) {
      const s = raw as LinuxProxyState | null;
      if (!s || typeof s !== 'object' || typeof s.mode !== 'string') return null;
      return LINUX_KEYS.every((k) => s[k] === undefined || typeof s[k] === 'string') ? s : null;
    },
    explain: (_c, r) => `系统拒绝了代理设置（gsettings：${firstLine(r)}）`,
  };
}

// ── 选择 ───────────────────────────────────────────────────────────────────

export interface ControlDeps {
  platform?: NodeJS.Platform;
  runner?: ToolRunner;
  env?: NodeJS.ProcessEnv;
}

export function systemProxyControl(deps: ControlDeps = {}): SystemProxyControl {
  const runner = deps.runner ?? systemRunner;
  const platform = deps.platform ?? process.platform;
  const picked = platform === 'win32' ? winControl(runner) : platform === 'darwin' ? macControl(runner) : linuxControl(runner, deps.env ?? process.env);
  return picked as SystemProxyControl;
}
