/**
 * 「整机出海」对系统代理的接管与还原（2026-12-23 从 net/vpn.ts 拆出，三个系统共用）。
 *
 * 要守住的一条：**我们的端口没了，系统代理就绝不能还指着它**——否则整台机器的浏览器都打不开网页。
 * 断开、正常退出时当场还原；进程被强杀、断电、蓝屏来不及还原的，靠动手之前先落盘的那份存档，下次启动补上：
 *  ① 接管前先把原样写进 vpn-sysproxy.json，再改系统设置（顺序不能反，否则中间断电就没有原样可还）；
 *  ② 正常断开 / 退出：按原样还原，核对确实不再指着我们的口之后才删掉存档；
 *     没还原成的一直记着，下一次断开、关停、进程退出都会再试，不会等到下次启动才有人管；
 *  ③ 任何别的退出路径（未捕获异常、连按两次 Ctrl+C）：'exit' 钩子里同步还原；
 *  ④ 启动时：系统代理还指着我们的口、而那个口上已经没有程序在听 → 按存档还原；没有存档（老版本留下的、
 *     或存档来自别的机器）就只把它关掉。那个口还有程序在听就不动，可能是同一台机器上的另一份 OwlAgent。
 *     这一次没做成也记着，断开、关停时再重新看一遍、重新试。
 * 用户期间自己设的代理，三个系统都不关、不覆盖；自己关掉的也不替他打开，只把地址换回原来的。
 * 「不再指着我们的口」不等于「还原好了」：还原到一半停下（某条命令失败、进程没了）也是这个样子。反过来，原来存着地址、没打开的，
 * 「原来的地址、开着」也不等于「还原到一半」：多半是用户自己又打开了它。两者长得一样，要靠存档里的记号分（OurTrace）：
 * 动手前记下「正在还原」和动手前的样子，没做成就记下停在什么样子。做完应当是什么样、还差哪几条，一律问 settle 和 restoreCommands，
 * 不差了才删存档。
 * Windows 的自动配置脚本，接管时会从系统里删掉，地址只剩存档里那一份：不写回的，改存档、删存档之前先把地址留在日志和提醒里。
 *
 * OWLAGENT_VPN_NO_AUTOSYS=1 时一概不碰系统设置（测试机的总闸），由调用方在进来之前判。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import * as alerts from '../core/alerts.js';
import { createLogger, redact } from '../core/logger.js';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { machineId } from '../core/platform/machine-id.js';
import { systemRunner, type ToolRunner } from '../core/platform/run-tool.js';
import { manualHint, systemProxyControl, type OurTrace, type ProxyCommand, type SystemProxyControl } from '../core/platform/system-proxy-control.js';

const log = createLogger('vpn');

export const SYSPROXY_RECORD = 'vpn-sysproxy.json';

/** half、undo、left 见 OurTrace：进程没了之后，下次启动靠它分清是我们停在半路，还是用户自己改的。 */
interface TakeoverRecord extends OurTrace {
  v: 1;
  platform: string;
  machine: string;
  port: number;
  prev: unknown;
  at: number;
}

/** 每个地址一条提醒：换了地址再丢一次，不能被上一条盖住。 */
const scriptAlert = (url: string): string => `vpn:pac:${redact(url)}`;

/** 本机这个端口上有没有程序在听。 */
export function portAlive(port: number, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (alive: boolean): void => {
      s.destroy();
      resolve(alive);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export interface TakeoverDeps {
  /** 存档放哪；空串＝还没有数据根（单测直调），只在内存里记。 */
  recordFile: string;
  /** 产品固定用的桥口：没有存档时也认得出这是我们留下的。 */
  defaultPort: number;
  platform?: NodeJS.Platform;
  runner?: ToolRunner;
  env?: NodeJS.ProcessEnv;
  machine?: () => string;
  isPortAlive?: (port: number) => Promise<boolean>;
}

/** 启动补还原的结果，见 restoreLeftover。 */
export type LeftoverResult = 'clean' | 'busy' | 'restored' | 'closed';

/** 一次还没做完的还原：要还成什么样（用户期间自己设的会并进来），和当时可能指过的那几个口。 */
interface Unrestored {
  prev: unknown;
  own: number[];
  port: number;
  trace?: OurTrace;
  /** 试过、没还原成时的原因。 */
  why?: string;
  /** 接管时删掉、这次又没有写回的自动配置脚本，还没告诉用户的。 */
  lost?: string;
}

export class SystemProxyTakeover {
  private readonly control: SystemProxyControl;
  private readonly runner: ToolRunner;
  private readonly platform: NodeJS.Platform;
  private readonly machine: () => string;
  private prev: unknown = null;
  private port = 0;
  /** 正管着、但改系统设置还没改完，或者只改成了一半。 */
  private trace: OurTrace | undefined;
  /** 本进程把系统代理指过去的口：还原时这几个都认作是自己的。 */
  private readonly used = new Set<number>();
  /** 正在还原、或者还原失败的那一次；还原成功才清掉。断开、关停、'exit' 钩子都按它接着做完。 */
  private unrestored: Unrestored | null = null;
  /** 启动补还原没做成的原因；没有这回事就是空串。单独记：它可能连存档都没有，再试时要重新看现状、看那个口有没有人在用。 */
  private leftoverWhy = '';
  private exitHook: (() => void) | null = null;

  constructor(private readonly deps: TakeoverDeps) {
    this.runner = deps.runner ?? systemRunner;
    this.platform = deps.platform ?? process.platform;
    this.machine = deps.machine ?? machineId;
    this.control = systemProxyControl({ platform: this.platform, runner: this.runner, env: deps.env });
  }

  /** 系统代理现在是不是由我们管着（值守只看这个：没还原成的时候绝不能再把死口写回去）。 */
  get active(): boolean {
    return this.port > 0;
  }

  /** 系统代理上还有没有该由我们还原的东西：正管着，上一次没还原成，或者启动时补还原没做成。断开和关停按这个判。 */
  get needsRestore(): boolean {
    return this.active || !!this.unrestored || !!this.leftoverWhy;
  }

  /** 上一次为什么没还原成；没有这回事就是空串。 */
  get stuckReason(): string {
    return this.unrestored ? (this.unrestored.why ?? '') : this.leftoverWhy;
  }

  /** 我们用过的口：固定口、这个进程用过的口，以及存档里记的口。 */
  private ownPorts(extra: number[] = []): number[] {
    return [...new Set([this.deps.defaultPort, ...this.used, ...extra])].filter((p) => p > 0);
  }

  private readRecord(): TakeoverRecord | null {
    if (!this.deps.recordFile) return null;
    try {
      const r = readJsonSafe<Partial<TakeoverRecord> | null>(this.deps.recordFile, null);
      return r && r.v === 1 && Number.isInteger(r.port) ? (r as TakeoverRecord) : null;
    } catch {
      return null; // 读不出 / 坏了：按没有存档处理（只关掉，不猜原样）
    }
  }

  /** 存档能用（同一台机器、同一种系统、形状对得上）时给出原样；否则 null。 */
  private usablePrev(r: TakeoverRecord | null): unknown {
    return r && r.platform === this.platform && r.machine === this.machine() ? this.control.revive(r.prev) : null;
  }

  /** 盘上有没有这台机器自己留下的还原存档。只有真改过系统代理才会有。 */
  hasOwnRecord(): boolean {
    return !!this.usablePrev(this.readRecord());
  }

  private traceOf(r: TakeoverRecord | null): OurTrace {
    return { half: !!r?.half, undo: !!r?.undo, left: this.control.revive(r?.left) };
  }

  private saveRecord(prev: unknown, port: number, trace?: OurTrace): void {
    if (!this.deps.recordFile) return;
    const body: TakeoverRecord = { v: 1, platform: this.platform, machine: this.machine(), port, prev, at: Date.now(), ...trace };
    writeJsonAtomic(this.deps.recordFile, body, { secret: true });
  }

  /** 把还原做到哪了记下来，盘上也记一份。盘上没记成不耽误还原：这个进程里照样记得，只是进程没了之后可能认不准。 */
  private note(job: Unrestored, trace: OurTrace): void {
    job.trace = trace;
    if (!job.prev) return; // 没有可用的存档：不能凭空造一份原样
    this.tellLost(job);
    try {
      this.saveRecord(job.prev, job.port, trace);
    } catch (e) {
      log.warn(`系统代理还原到哪一步没记下来（${(e as Error).message}）——还原照常进行`);
    }
  }

  /** 用户已经换了别的设置，原来的自动配置脚本就不写回了。它的地址只有存档里有，存档一改一删就找不回来，所以先留在日志和提醒里。 */
  private tellLost(job: Pick<Unrestored, 'lost'>): void {
    if (!job.lost) return;
    const text = `原来的自动配置脚本没有写回，因为系统代理已经换成了别的设置。以后上不了公司内网的话，请到系统的代理设置里把脚本地址填回去：${redact(job.lost)}`;
    log.warn(text);
    alerts.raise(scriptAlert(job.lost), 'warn', `⚠️ ${text}`, { fp: 'lost' });
    job.lost = undefined;
  }

  /** 接管期间换了自动配置脚本，断开时只能写回一个：换下来的地址留在日志里。 */
  private logReplaced(prev: unknown, merged: unknown): void {
    const was = this.control.scriptUrl?.(prev);
    if (was && this.control.scriptUrl?.(merged) !== was) log.warn(`自动配置脚本换过了，断开 VPN 时写回新的那个。换下来的地址是：${was}`);
  }

  private dropRecord(job: Unrestored): void {
    this.tellLost(job);
    if (!this.deps.recordFile) return;
    try {
      fs.rmSync(this.deps.recordFile, { force: true });
    } catch (e) {
      log.warn(`系统代理的还原存档没删掉（${(e as Error).message}）——下次启动会再核对一次，不影响使用`);
    }
  }

  /** 逐条执行；有失败也把剩下的做完（还原时一处失败不能连累别处），最后一并报。标了 must 的没做成就停。 */
  private async exec(cmds: ProxyCommand[]): Promise<string[]> {
    const bad: string[] = [];
    for (const c of cmds) {
      const r = await this.runner.run(c.file, c.args, { timeoutMs: 10_000 });
      const why = r.code === 0 ? null : this.control.explain(c, r);
      if (why) bad.push(why);
      if (why && c.must) break;
    }
    return [...new Set(bad)];
  }

  /**
   * 照现状看还差哪几条还原命令；空＝没有什么要还原的了。用户期间自己设的先并进 job.prev，之后重试、核对都按并好的这份来。
   * 现状读不出来（now 给 null）就照原样全写回：宁可多写，也不留死口。没有原样可用时，只差把指着我们的口的关掉。
   */
  private plan(job: Unrestored, now: unknown): ProxyCommand[] {
    if (!now) return this.control.restoreCommands(job.prev, job.own);
    if (job.prev) {
      const was = this.control.scriptUrl?.(job.prev);
      job.prev = this.control.settle(job.prev, job.own, now, job.trace);
      if (was && this.control.scriptUrl?.(job.prev) !== was) job.lost = was;
    }
    return this.remaining(job, now);
  }

  private remaining({ prev, own }: Unrestored, now: unknown): ProxyCommand[] {
    return prev ? this.control.restoreCommands(prev, own, now) : this.control.offCommands(now, own);
  }

  /**
   * 执行还原命令，再读回来核对。不能只看退出码：没有桌面会话的 gsettings 什么都没改也返回成功，
   * 只凭这个删掉存档，以后就再也没有原样可还。Windows 沿用原来的判据：命令成功即成功。
   */
  private async execRestore(cmds: ProxyCommand[], job: Unrestored, now: unknown): Promise<string[]> {
    if (!cmds.length) return [];
    this.note(job, { ...job.trace, undo: true, left: now ?? job.trace?.left });
    const bad = await this.exec(cmds);
    if (this.platform === 'win32' && !bad.length) return bad;
    let after: unknown = null;
    try {
      after = await this.control.read(job.prev);
    } catch (e) {
      if (!bad.length) bad.push(`没法确认有没有还原：${(e as Error).message}`);
    }
    if (after && !bad.length) {
      bad.push(...job.own.filter((p) => this.control.touches(after, p)).map((p) => `命令没有报错，但系统代理还指着 127.0.0.1:${p}`));
      if (!bad.length && this.remaining(job, after).length) bad.push('命令没有报错，但系统代理还没有回到原来的设置');
    }
    if (bad.length && after) this.note(job, { half: job.trace?.half, left: after }); // 停在这个样子：下次再看还是这样，就是没有别人动过
    return bad;
  }

  /**
   * 通知正在运行的软件重读系统代理；失败不影响结果，平时也不等它。
   * waitMs＝后端正要退出时最多等多久：Windows 上普通子进程会随后端一起被结束，不等的话通知多半发不出去，
   * 开着的浏览器就一直用旧代理。到点还没发完，就再发一个不随后端结束的。
   */
  private async announce(waitMs = 0): Promise<void> {
    const c = this.control.announce;
    if (!c) return;
    const sent = this.runner.run(c.file, c.args, { timeoutMs: 60_000 }).then(() => true, () => true);
    if (waitMs <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); });
    if (!(await Promise.race([sent, late]))) this.runner.runDetached?.(c.file, c.args);
    clearTimeout(timer);
  }

  /** 接管：系统代理指到 127.0.0.1:port。做不成就抛人话，且已经改动的部分先还原回去。 */
  async enable(port: number): Promise<void> {
    const blocked = this.control.unavailable();
    if (blocked) throw new Error(`${blocked}。要让浏览器也走 VPN，请在系统的网络代理设置里手动填写：${manualHint(port)}；断开 VPN 后记得关掉`);
    const { known, state, lost } = await this.look();
    const prev = known ? this.control.merge(known, state) : state; // 接管期间新换上的网卡，也要先记下它的原样
    const refused = this.control.refuse(prev);
    if (refused) throw new Error(refused);
    const trace: OurTrace = { half: true, left: state };
    try {
      this.saveRecord(prev, port, trace); // 先有存档，再动系统设置
    } catch (e) {
      throw new Error(`原来的系统代理设置存不下来（${(e as Error).message}），怕出意外后还原不了，所以没有改动系统代理`);
    }
    const script = this.control.scriptUrl?.(state);
    if (script) alerts.clear(scriptAlert(script)); // 用户已经填回去了
    this.tellLost({ lost });
    if (known) this.logReplaced(known, prev);
    this.prev = prev;
    this.port = port;
    this.used.add(port);
    this.trace = trace;
    this.unrestored = null; // 上一次没还原成的（包括启动时没补成的）原样已经并进 prev，由这一次接着负责
    this.leftoverWhy = '';
    this.hookExit();
    const bad = await this.exec(this.control.applyCommands(state, port));
    // 有的命令没做成也返回成功（没有桌面会话的 gsettings 就是），读回来对一遍才算数。
    // Windows 沿用原来的判据：命令成功即成功。
    const ok = !bad.length && (this.platform === 'win32' || (await this.control.read(state).then((s) => this.control.pointsAt(s, port), () => false)));
    if (!ok) {
      // 改了一部分的，当场整份写回；一处都没改动（比如 macOS 普通账号）就没有什么要写回的
      const untouched = await this.control.read(state).then((s) => JSON.stringify(s) === JSON.stringify(state), () => false);
      const undo = await this.release(!untouched);
      const left = undo.length ? `。改了一半，退回去也没成功（${undo.join('；')}），系统代理可能还指着 127.0.0.1:${port}` : '';
      throw new Error(`${bad.join('；') || '系统代理没有改成'}${left}。要让浏览器也走 VPN，请在系统的网络代理设置里手动填写：${manualHint(port)}；断开 VPN 后记得关掉`);
    }
    this.trace = undefined;
    try {
      this.saveRecord(prev, port); // 改完整了，去掉「改到一半」的记号
    } catch (e) {
      log.warn(`系统代理的还原存档没更新成（${(e as Error).message}）——不影响还原`);
    }
    void this.announce();
  }

  /**
   * 接管前看清楚两件事：现在是什么样（state）；如果现在这个样子是我们自己改出来的，真正的原样是什么（known，没有就是 null）。
   * 我们自己改的有三种：正管着；这个进程里上一次没还原成；上一次没来得及还原就崩溃、断电了（原样在存档里）。
   * 后两种里，用户后来自己设的那几项已经是新的原样，由 settle 并进来，不能照旧存档记。
   */
  private async look(): Promise<{ known: unknown; state: unknown; lost?: string }> {
    if (this.active) return { known: this.prev, state: await this.control.read(this.prev) };
    const rec = this.readRecord();
    const known = this.unrestored?.prev ?? this.usablePrev(rec);
    const own = this.ownPorts([...(this.unrestored?.own ?? []), ...(known && rec ? [rec.port] : [])]);
    const state = await this.control.read(known);
    const job: Unrestored | null = known ? { prev: known, own, port: 0, trace: this.unrestored ? this.unrestored.trace : this.traceOf(rec) } : null;
    if (job && this.plan(job, state).length) {
      own.forEach((p) => this.used.add(p));
      return { known: job.prev, state, lost: job.lost };
    }
    // 没有什么要还原的了（已经是原样，或者用户自己改过）：现在的样子就是原样，也只接管现在在用的那张网卡
    return { known: null, state: known ? await this.control.read() : state, lost: job?.lost };
  }

  /**
   * 值守的一拍：系统代理被外部改掉、或 macOS 换了一张网卡时，重新指回当前桥口。
   * 返回 null＝一切正常；否则返回改之前的样子（给日志用）。
   */
  async check(): Promise<string | null> {
    if (!this.active || (await this.control.glance?.(this.port))) return null;
    const state = await this.control.read();
    if (!this.active || this.control.pointsAt(state, this.port)) return null; // 读的这会儿可能已经断开了，绝不再写回去
    const merged = this.control.merge(this.prev, state);
    if (merged !== this.prev) {
      const refused = this.control.refuse(merged);
      if (refused) throw new Error(refused);
      this.saveRecord(merged, this.port); // 新网卡的原样也要先记下来；没存成就抛出去，下一拍重新来，绝不没存档就改
      this.logReplaced(this.prev, merged);
      this.prev = merged;
    }
    const bad = await this.exec(this.control.applyCommands(state, this.port));
    if (bad.length) {
      const now = await this.control.read(state).catch(() => null);
      // 改了一部分才算我们停在半路；一处都没改动，现在这个样子就还是别人设的
      this.trace = now && JSON.stringify(now) !== JSON.stringify(state) ? { left: now } : undefined;
      throw new Error(bad.join('；'));
    }
    this.trace = undefined;
    void this.announce();
    return JSON.stringify(state);
  }

  /**
   * 按原样还原；上一次没还原成的，这里再试一次。没还原成会抛（原样和存档都留着，下次断开、退出、启动时再试）；
   * 无论成败，从这一刻起都不再算接管中。announceWaitMs 见 announce。
   */
  async disable(announceWaitMs = 0): Promise<void> {
    if (!this.needsRestore) return;
    if (!this.active && !this.unrestored) {
      await this.retryLeftover(announceWaitMs); // 只剩启动时没补成的那一次
      return;
    }
    const bad = await this.release();
    await this.announce(announceWaitMs);
    if (bad.length) throw new Error(bad.join('；'));
  }

  /** 要还原的那一次：正管着就是现在这份，否则是上一次没还原成的。 */
  private toRestore(): Unrestored | null {
    return this.active ? { prev: this.prev, own: this.ownPorts(), port: this.port, trace: this.trace } : this.unrestored;
  }

  /** whole＝刚才接管只改成了一部分，当场退回去：这会儿没有别人动过，不必看现状，整份写回。 */
  private async release(whole = false): Promise<string[]> {
    const job = this.toRestore();
    if (!job) return [];
    this.port = 0; // 先收手再还原：值守那一拍此刻若正读着，回来看到已收手就不会再写回
    this.prev = null;
    this.trace = undefined;
    this.unrestored = job;
    const now = whole ? null : await this.control.read(job.prev).catch(() => null);
    const bad = await this.execRestore(this.plan(job, now), job, now);
    if (bad.length) {
      job.why = bad.join('；');
      return bad;
    }
    this.unrestored = null;
    this.unhookExit();
    this.dropRecord(job);
    return bad;
  }

  /** 进程马上要没了，来不及等异步：同步还原。核对确实还原了才删存档；没做成、没法确认的留给下次启动。 */
  private restoreNow(): void {
    const job = this.toRestore();
    if (!job) return;
    this.port = 0;
    this.unrestored = null;
    const now = this.control.readSync(job.prev);
    const cmds = this.plan(job, now);
    if (cmds.length) this.note(job, { ...job.trace, undo: true, left: now ?? job.trace?.left });
    let ok = true;
    for (const c of cmds) {
      const r = this.runner.runSync(c.file, c.args, { timeoutMs: 3_000 });
      if (r.code === 0 || !this.control.explain(c, r)) continue;
      ok = false;
      if (c.must) break;
    }
    if (cmds.length && (!ok || this.platform !== 'win32')) { // Windows 沿用原来的判据：命令成功即成功
      const after = this.control.readSync(job.prev);
      ok = ok && !!after && !this.remaining(job, after).length;
      if (!ok && after) this.note(job, { half: job.trace?.half, left: after });
    }
    const a = this.control.announce;
    if (a) this.runner.runDetached?.(a.file, a.args);
    if (ok) this.dropRecord(job);
  }

  private hookExit(): void {
    if (this.exitHook) return;
    this.exitHook = () => this.restoreNow();
    process.once('exit', this.exitHook);
  }

  private unhookExit(): void {
    if (this.exitHook) process.removeListener('exit', this.exitHook);
    this.exitHook = null;
  }

  /**
   * 启动时补还原。'clean'＝没有残留；'busy'＝那个口还有程序在用，不动；'restored'＝按存档还原了；'closed'＝没有可用的存档，只关掉了。
   * 没还原成会抛，存档留着，并且记下来（needsRestore），之后断开、关停都会再走一遍这里。
   */
  restoreLeftover(): Promise<LeftoverResult> {
    return this.retryLeftover(0);
  }

  private async retryLeftover(announceWaitMs: number): Promise<LeftoverResult> {
    try {
      const r = await this.fixLeftover(announceWaitMs);
      this.leftoverWhy = '';
      return r;
    } catch (e) {
      this.leftoverWhy = (e as Error).message || '原因不明';
      throw e;
    }
  }

  private async fixLeftover(announceWaitMs: number): Promise<LeftoverResult> {
    if (this.active) return 'clean';
    const rec = this.readRecord();
    const noDesktop = !!this.control.unavailable();
    if (noDesktop && !rec) return 'clean';
    const job: Unrestored = { prev: this.usablePrev(rec), own: this.ownPorts(rec ? [rec.port] : []), port: rec?.port ?? 0, trace: this.traceOf(rec) };
    const state = await this.control.read(job.prev);
    const cmds = this.plan(job, state);
    if (!cmds.length) {
      // 不在桌面会话里（远程登录、计划任务）读到的可能不是用户桌面那一份，不能据此删掉唯一的存档
      if (!noDesktop) this.dropRecord(job);
      return 'clean';
    }
    for (const p of job.own.filter((x) => this.control.touches(state, x))) {
      if (!(await (this.deps.isPortAlive ?? portAlive)(p))) continue;
      log.warn(`系统代理还指着 VPN 的回环口 ${p}，而那个口上有程序在用——可能是这台机器上的另一份 OwlAgent，没有动它`);
      return 'busy';
    }
    const bad = await this.execRestore(cmds, job, state);
    await this.announce(announceWaitMs);
    if (bad.length) throw new Error(bad.join('；'));
    this.dropRecord(job);
    return job.prev ? 'restored' : 'closed';
  }
}

/**
 * 不经后端也能补还原（后端被强行结束之后，停止脚本可以直接调）：
 *   node -e "import('<程序根>/apps/backend/dist/net/sysproxy-takeover.js').then((m) => m.restoreLeftoverSystemProxy('<应用数据根>'))"
 * 没有残留时不改任何设置；认 OWLAGENT_VPN_NO_AUTOSYS。
 */
export async function restoreLeftoverSystemProxy(appDataRoot: string, defaultPort = 17890): Promise<LeftoverResult> {
  if (process.env.OWLAGENT_VPN_NO_AUTOSYS === '1') return 'clean';
  return new SystemProxyTakeover({ recordFile: path.join(appDataRoot, SYSPROXY_RECORD), defaultPort }).restoreLeftover();
}
