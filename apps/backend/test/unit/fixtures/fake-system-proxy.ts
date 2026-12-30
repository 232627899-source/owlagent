/**
 * 三个系统「系统代理设置」的假机器：照各系统命令的真实写法读写一份内存里的设置，并把收到的命令记账。
 * 用它测接管与还原，绝不碰真机的代理设置。
 */
import type { ToolOptions, ToolResult, ToolRunner } from '../../../src/core/platform/run-tool.js';

const ok = (stdout = ''): ToolResult => ({ code: 0, stdout, stderr: '', missing: false, timedOut: false });
const fail = (code: number, stdout = '', stderr = ''): ToolResult => ({ code, stdout, stderr, missing: false, timedOut: false });

export interface FakeMachine extends ToolRunner {
  /** 收到过的写命令（读命令不记）。 */
  writes: string[][];
  /** 「发出去就不管、本进程退出后照样跑完」的那些命令。 */
  detached: string[][];
  /** 每条命令执行前先问它：返回结果＝用这个结果顶替（模拟失败、模拟期间别的事发生）。 */
  before?: (file: string, args: string[]) => ToolResult | undefined | Promise<ToolResult | undefined>;
  /** 当前系统代理的样子（断言用，三个系统统一成一种写法）。 */
  snapshot(): unknown;
}

function machine(handle: (file: string, args: string[]) => ToolResult, isWrite: (file: string, args: string[]) => boolean, snapshot: () => unknown): FakeMachine {
  const m: FakeMachine = {
    writes: [],
    detached: [],
    snapshot,
    async run(file: string, args: string[], _opts?: ToolOptions) {
      const early = await m.before?.(file, args);
      if (isWrite(file, args)) m.writes.push([file, ...args]);
      return early ?? handle(file, args);
    },
    runSync(file: string, args: string[]) {
      if (isWrite(file, args)) m.writes.push([file, ...args]);
      return handle(file, args);
    },
    runDetached(file: string, args: string[]) {
      m.detached.push([file, ...args]);
    },
  };
  return m;
}

export function fakeWindows(init: { enable?: string; server?: string; auto?: string } = {}) {
  const reg = new Map<string, string>();
  if (init.enable !== undefined) reg.set('ProxyEnable', init.enable);
  if (init.server !== undefined) reg.set('ProxyServer', init.server);
  if (init.auto !== undefined) reg.set('AutoConfigURL', init.auto);
  const m = machine(
    (file, args) => {
      if (file === 'powershell') return ok();
      if (args[0] === 'query') {
        const lines = [...reg].map(([k, v]) => `    ${k}    ${k === 'ProxyEnable' ? 'REG_DWORD' : 'REG_SZ'}    ${v}`);
        return ok(['', String(args[1]), ...lines, ''].join('\r\n'));
      }
      const name = args[args.indexOf('/v') + 1];
      if (args[0] === 'delete') return reg.delete(name) ? ok('操作成功完成。') : fail(1, '', '错误: 系统找不到指定的注册表项或值。\r\n');
      const value = args[args.indexOf('/d') + 1];
      reg.set(name, args.includes('REG_DWORD') ? `0x${value}` : value);
      return ok('操作成功完成。');
    },
    (file, args) => file === 'powershell' || args[0] === 'add' || args[0] === 'delete',
    () => ({ enable: reg.get('ProxyEnable') ?? null, server: reg.get('ProxyServer') ?? null, ...(reg.has('AutoConfigURL') ? { auto: reg.get('AutoConfigURL') } : {}) }),
  );
  return Object.assign(m, { reg });
}

export interface FakeMacService {
  device: string;
  web: { on: boolean; server: string; port: number; auth?: boolean };
  secure: { on: boolean; server: string; port: number; auth?: boolean };
  autoOn: boolean;
}

export function macService(device: string, over: Partial<FakeMacService> = {}): FakeMacService {
  return { device, web: { on: false, server: '', port: 0 }, secure: { on: false, server: '', port: 0 }, autoOn: false, ...over };
}

export function fakeMac(services: Record<string, FakeMacService>, iface = 'en0') {
  const state = { services, iface, admin: true };
  const entryText = (e: FakeMacService['web']): string =>
    `Enabled: ${e.on ? 'Yes' : 'No'}\nServer: ${e.server}\nPort: ${e.port}\nAuthenticated Proxy Enabled: ${e.auth ? 1 : 0}\n`;
  const m = machine(
    (file, args) => {
      if (file === '/sbin/route') return ok(`   route to: default\n  interface: ${state.iface}\n`);
      if (file === '/usr/sbin/scutil') {
        const s = Object.values(services).find((x) => x.device === state.iface);
        const lines = s
          ? [['HTTP', s.web], ['HTTPS', s.secure]].flatMap(([k, e]) => {
              const p = e as FakeMacService['web'];
              return [`  ${k as string}Enable : ${p.on ? 1 : 0}`, ...(p.server ? [`  ${k as string}Port : ${p.port}`, `  ${k as string}Proxy : ${p.server}`] : [])];
            }).concat(s.autoOn ? ['  ProxyAutoConfigEnable : 1'] : [])
          : [];
        return ok(`<dictionary> {\n${lines.join('\n')}\n}\n`);
      }
      const [op, name] = args;
      if (op === '-listnetworkserviceorder') {
        const list = Object.entries(services).map(([n, s], i) => `(${i + 1}) ${n}\n(Hardware Port: ${n}, Device: ${s.device})\n`);
        return ok(`An asterisk (*) denotes that a network service is disabled.\n${list.join('\n')}`);
      }
      const svc = services[name];
      if (!svc) return fail(8, '** Error: Unable to find item in network database.\n');
      if (op === '-getwebproxy') return ok(entryText(svc.web));
      if (op === '-getsecurewebproxy') return ok(entryText(svc.secure));
      if (op === '-getautoproxyurl') return ok(`URL: ${svc.autoOn ? 'http://pac.test/p.pac' : '(null)'}\nEnabled: ${svc.autoOn ? 'Yes' : 'No'}\n`);
      if (!state.admin) return fail(14, '** Error: Command requires admin privileges.\n');
      const key = op.includes('securewebproxy') ? 'secure' : 'web';
      if (op === '-setautoproxystate') svc.autoOn = args[2] === 'on';
      else if (op.endsWith('state')) svc[key].on = args[2] === 'on';
      else svc[key] = { on: true, server: args[2], port: Number(args[3]) };
      return ok();
    },
    (_file, args) => String(args[0]).startsWith('-set'),
    () => Object.fromEntries(Object.entries(services).map(([n, s]) => [n, { web: { ...s.web }, secure: { ...s.secure }, autoOn: s.autoOn }])),
  );
  return Object.assign(m, { state });
}

export function fakeGnome(init: Record<string, string> = {}) {
  const S = 'org.gnome.system.proxy';
  const kv = new Map<string, string>(Object.entries({
    [`${S} mode`]: "'none'", [`${S} autoconfig-url`]: "''", [`${S}.http host`]: "''", [`${S}.http port`]: '8080', [`${S}.http use-authentication`]: 'false',
    [`${S}.https host`]: "''", [`${S}.https port`]: '0', [`${S}.socks host`]: "''", [`${S}.socks port`]: '0', ...init,
  }));
  /** 没有桌面会话时 gsettings 的真实表现：打一行警告、什么都没改、退出码照样是 0。 */
  const state = { dropWrites: false };
  const m = machine(
    (_file, args) => {
      if (args[0] === 'list-recursively') return ok([...kv].map(([k, v]) => `${k} ${v}`).join('\n') + '\n');
      if (!state.dropWrites) kv.set(`${args[1]} ${args[2]}`, args[3]);
      return ok();
    },
    (_file, args) => args[0] === 'set',
    () => Object.fromEntries(kv),
  );
  return Object.assign(m, { state, kv });
}
