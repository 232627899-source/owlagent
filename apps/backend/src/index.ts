import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { createBackendHttpServer } from './server/route-start.js';
import { PROGRAM_ROOT, resolveAppDataRoot, resolveDataRoots, type DataRoots } from './config/paths.js';
import { createLogger, installConsoleRedaction } from './core/logger.js';
import { checkStartupPolicy } from './config/startup-policy.js';
import { ProcessGuard } from './runtime/process-guard.js';
import { RealtimeRegistry } from './server/realtime-registry.js';
import { createMinimalApp, markReady } from './server/bootstrap.js';
import { AuthService } from './auth/service.js';
import { startMemoryMonitor, stopMemoryMonitor, logMemoryHighWater } from './core/memory-monitor.js';
import { spawnNanny } from './core/nanny-spawn.js';
import { startDiskMonitor, stopDiskMonitor } from './core/disk-monitor.js';
import * as alerts from './core/alerts.js';
import { startLoopWatchdog, stopLoopWatchdog } from './runtime/loop-watchdog.js';
import { drainAllScopes, registerShutdownHandler } from './core/runtime-scope.js';
import { isBenignError } from './core/benign-errors.js';
import { flushAllConversations } from './chat/conversations.js';
import { activeWorkCount } from './runtime/inflight.js';
import { reclaimOrphanEngines, snapshotOrphanLedger } from './runtime/engine-pids.js';
import { posixListeners } from './runtime/posix-process.js';
import { installFacts, startRefusal } from './runtime/install-guard.js';
import { listenWithProxyProtocol, proxyProtocolEnabled } from './server/proxy-protocol.js';
import { scrubLeakedSecrets } from './core/secret-scrub.js';

const log = createLogger('boot');
const PORT = Number(process.env.OWLAGENT_PORT || 8787);

installConsoleRedaction(); // 第三方组件自己往控制台打的东西也过一遍密钥脱敏（会被看护进程接进启动输出·2026-09-27）
installGlobalSafetyNet();

main().catch((err) => {
  log.error('后端启动失败', err);
  // T11：启动失败＝致命档 70（与一键重启 71、配置错 78、看门狗 86 各走各的取证目录，
  //   supervisor.mjs 一眼分得清这次是哪一档，不必再翻日志猜）。启动半途可能已有 worker/timer，
  //   不能只设 exitCode 等自然退出，否则损坏主数据会留下永不就绪也不退出的半初始化进程。
  process.exitCode = 70;
  setTimeout(() => process.exit(70), 50);
});

async function main(): Promise<void> {
  const t0 = Date.now();

  // macOS / Linux：云服务器安装没有公开模式、或者用管理员身份替别的账号启动，都不往下走。
  //   放在最前面，而且只写标准错误：这时往数据目录里写任何东西（包括日志），都会留下服务账号读不了的文件。
  const refusal = process.platform === 'win32' ? '' : startRefusal(installFacts(PROGRAM_ROOT, resolveAppDataRoot()));
  if (refusal) {
    console.error(refusal);
    process.exit(78); // 配置错：监督器见到 78 不再反复拉起
  }

  // —— 第①段（同步）：最小路由 + 健康端点 + 启动页，目标 1–2 秒内可探活（血泪第 15 条）——
  const roots = resolveDataRoots();
  log.info('数据根已定位', {
    portable: roots.portable,
    app: roots.appDataRoot,
    agent: roots.agentDataRoot,
  });

  const publicMode = process.env.OWLAGENT_PUBLIC_MODE === '1';

  // 监听地址：本地默认回环(127.0.0.1，最安全)；云端/公开模式默认 0.0.0.0(域名/公网可达)。
  // 显式 OWLAGENT_HOST 始终优先——例如云端置于 nginx/caddy 反代之后时仍可锁回 127.0.0.1。
  const HOST = process.env.OWLAGENT_HOST || (publicMode ? '0.0.0.0' : '127.0.0.1');

  // —— RWR-O04 启动策略（用户 2026-08-15 文档）：不安全组合**拒绝启动**——
  //    ①非回环绑定但未启用公开模式（堵「显式非本机地址绕过公开模式」）；
  //    ②公开模式下口令过弱；③公开模式未声明可信代理头（警示）。拒绝＝直接退出，绝不带病监听。
  // 口令已散列存储、长度不可逆读——弱口令闸落在建号/改密入口（公开模式 8 位），此处不做启动期伪校验。
  const policy = checkStartupPolicy({
    host: HOST,
    publicMode,
    trustProxyDeclared: !!process.env.OWLAGENT_TRUST_PROXY,
    proxyProtocol: proxyProtocolEnabled(), // 随包 HTTPS 域名版经 PROXY 协议递真实来源：不必再提示
  });
  for (const w of policy.warnings) log.warn('启动策略警示：' + w);
  if (!policy.ok) {
    for (const r of policy.refusals) log.error('启动策略拒绝：' + r);
    console.error(policy.refusals.join('\n'));
    process.exit(78); // 配置错退出码：外层监督器见 78 不自动重启（配置病重启也治不好）
  }

  // —— RWR-O04 进程守卫：单实例锁 + 心跳 + 停止前逐项核对（PID/映像/令牌）——
  //    重复启动自动让位；停止脚本据此**只杀核验通过的本产品进程**，绝不按端口强杀未知进程。
  const guard = new ProcessGuard(roots.appDataRoot, { port: PORT });
  if (!guard.acquire()) {
    process.exit(0); // 已有实例在跑：干净让位（不算失败）
  }
  // T94：这里原先挂 SIGINT/SIGTERM → guard.release() → process.exit(0)，**抢在** registerGracefulShutdown
  //   之前把进程干掉——排空、会话冲刷、server.close 一律来不及跑（这就是「停了丢最后几秒对话」的真凶）。
  //   守卫释放挪到 shutdown() 末尾；'exit' 兜底钩**保留**：任何路径退出（含 process.exit）都不许留下过期守卫档案，
  //   否则下次启动会看见「心跳新鲜的活实例」而让位退出＝起不来。
  process.once('exit', () => guard.release());

  // 首次启动会写账号、初始密码和本机令牌。只有通过启动策略且拿到守卫的实例可以初始化。
  const auth = new AuthService(roots.appDataRoot, { publicMode });
  auth.init();
  if (publicMode) log.info('运行在公开/云端模式：静态令牌禁用、强制登录');

  const { app, loadRoutes } = createMinimalApp(roots, auth);
  const server = createBackendHttpServer(app);

  const realtime = new RealtimeRegistry();
  realtime.attach(server);
  // 未来的 WS 通道（聊天流/终端/工作组/浏览器接管）都经 realtime.register(...) 登记

  // macOS 允许一个程序听 0.0.0.0、另一个听 127.0.0.1 的同一端口，两边都不报错，请求会落到哪边全凭运气。
  //   所以那里不能只等 EADDRINUSE，先查一遍有没有别人在听。
  if (process.platform === 'darwin') {
    const owner = posixListeners([PORT])?.get(PORT); // 0＝有人在听，但属于另一个用户
    if (owner !== undefined && owner !== process.pid) throw new Error(portBusyText());
  }
  await new Promise<void>((resolve, reject) => {
    // 端口被占用（黑盒 BUG-07 复核补一条人话）：EADDRINUSE 原始英文堆栈会让「运行日志」攒一堆看不懂的错。
    //   如实翻成中文人话（是哪个地址被占、怎么办）再退——监督器按退避自动重试，占端口的程序一让位就能自愈拉起。
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e && e.code === 'EADDRINUSE') {
        reject(new Error(portBusyText()));
        return;
      }
      reject(e);
    });
    // 云端 HTTPS 域名版（代理拉起后端时才带 OWLAGENT_PROXY_PROTOCOL=1）：外层先读掉代理递来的真实来源再交给 HTTP 服务；
    //   其余所有形态照旧 server.listen（server/proxy-protocol.ts 头注写了为什么、以及实测过的两处 Node 细节）。
    if (proxyProtocolEnabled()) void listenWithProxyProtocol(server, PORT, HOST).then(() => resolve());
    else server.listen(PORT, HOST, () => resolve());
  });
  log.info(`后端已监听 http://${HOST}:${PORT}（第①段用时 ${Date.now() - t0}ms）`);

  // 内存看护（用户 2026-07-06·长任务静默崩溃排查）：进程内量内存、逼近堆上限提前告警。
  //   只观测记日志、绝不干预；把"悄无声息的内存崩溃"变成"崩溃前有迹可循"，便于事后定位吃内存的元凶。
  //   真正的崩溃自愈（自动重启）+ 原因落盘（stderr 里的 FATAL）由外层启动器守护完成，两者互补。
  startMemoryMonitor({ historyDir: path.join(roots.appDataRoot, 'diagnostics') }); // 2026-10-21：每 10 分钟落一行健康快照（崩溃后有据可查）

  // 2026-10-21：看护的看护——监督器无声消失后 20 秒内拉回来（今天本机遇到三次，云上也有同型崩溃）。
  //   只拉独立进程，不碰启动链；测试里不拉（NODE_TEST_CONTEXT），OWLAGENT_NO_NANNY=1 可关。
  spawnNanny();

  // T133 磁盘低水位守卫：每 5 分钟量一次数据根所在盘的余量。**只观测、只告警，绝不拦任何写入、绝不删任何东西**——
  //   磁盘真满了由各处写盘路径如实报错，这里做的是「见底之前先说一声」。定时器 unref，绝不拖住进程退出。
  //   告警走 T143 系统健康事件总线（网页收件箱 + IM 一条不落）；恢复即 clear，下次再坏照常报。
  startDiskMonitor({
    roots: [roots.appDataRoot, roots.agentDataRoot],
    onLow: (tier, s, text) =>
      alerts.raise('disk:low', tier === 'critical' ? 'error' : 'warn', text, {
        // 档位或整数 GB 变了＝情况变了，照常触达；原地不动的同一情况只更新时间戳，不打扰。
        fp: `disk|${tier}|${Math.round(s.freeBytes / 1e9)}`,
        meta: { root: s.root, freeBytes: s.freeBytes, totalBytes: s.totalBytes, tier },
      }),
    onRecover: () => alerts.clear('disk:low'),
  });

  // T97 事件循环卡死看门狗：主线程每 5s 往共享内存写心跳，独立工作线程每 1s 读；
  //   连续 OWLAGENT_LOOP_STALL_MS（默认 30s）没更新 → 落现场 → 主线程一恢复就走关停链退 86；
  //   主线程真·永久吊死（宽限期内一次都不吭声）→ 工作线程强制结束进程 + 落 loop-stall.flag 交监督器立刻拉起。
  startLoopWatchdog({ appDataRoot: roots.appDataRoot });

  // T94：上一条命留下的引擎子进程回收——延后 10 秒再起 PowerShell 核对，避开开机冷盘首屏加载高峰；核对无误才动手。
  //   台账必须**现在**就读出来留着：10 秒里本进程一起引擎子进程，台账就被改写成「现在在跑的」，那时再读会把自己的子进程当遗留杀掉。
  const orphanLedger = snapshotOrphanLedger(roots.appDataRoot);
  setTimeout(() => { void reclaimOrphanEngines(roots.appDataRoot, orphanLedger).catch(() => undefined); }, 10_000).unref();

  registerGracefulShutdown(server, guard);
  // 监听、鉴权和关停处理都就位后再加载业务依赖。加载失败仍按启动失败退出。
  const { runFactorySeeding, runDeferredInit } = await loadRoutes();

  // —— 第②段（异步，监听之后）：重型初始化推迟进行，不阻塞首屏可交互 ——
  void heavyInit(roots, runFactorySeeding, runDeferredInit)
    .then(() => {
      markReady();
      log.info(`重型初始化完成，已就绪（总用时 ${Date.now() - t0}ms）`);
    })
    .catch((err) => log.error('重型初始化失败（不影响已起的最小服务）', err));

}

async function heavyInit(_roots: DataRoots, runFactorySeeding: () => Promise<void>, runDeferredInit: () => Promise<void>): Promise<void> {
  // 先让监听、关停钩子和已排队的 I/O 就位，再执行初始化，不额外等待固定时长。
  await new Promise<void>((resolve) => setImmediate(resolve));
  // 模块 A·出厂播种（开发文档 §3.4 本地首启 / 云端管理员启动）：给内置管理员幂等播种八大角色三件套。
  //   异步、不阻塞启动；播种器内部已吞掉所有异常，绝不连累主服务。
  // 秒开方案 6.6：监听前装配里的一次性重活（影子层回填/存量风险重估/启动对账）挪到监听后这里跑——
  // 大数据量用户监听时间不再被回填阻塞（曾有 60s 尖峰）。跑完才 markReady（就绪语义不变）。
  try {
    await runDeferredInit();
  } catch (e) {
    log.error('延迟初始化（影子层回填/风险自检/对账）失败（不挡主链）', e);
  }
  await runFactorySeeding();
  // 已经落了盘的密钥原地抹掉（2026-09-27 自检深挖：飞书组件曾把应用密钥带进启动输出与崩溃现场）——等长星号、只动密钥那几个字节
  try {
    const sc = scrubLeakedSecrets(_roots.appDataRoot);
    if (sc.files) log.info(`已把 ${sc.files} 个日志 / 崩溃现场文件里残留的 ${sc.spots} 处密钥原地抹掉（换成等长星号，其余一个字不动）`);
  } catch {
    /* 清旧账失败绝不连累开机 */
  }
  // 本地多模态（语音识别/合成）不再开机常驻：改为「任务来了自动启动、空闲 30 秒自动关闭」
  // （用户 2026-07-03：别让本地大模型白占内存）。按需拉起在 media/local-multimodal.ts 的
  // ensureAsrUp/ensureTtsUp 里，转写/朗读/麦克风入口都会自动触发，用户无感。
}

/** 必须写成 function：main() 在文件开头就同步跑到端口检查，写成 const 的话那时还没有初始化，报出来的是英文 ReferenceError。 */
function portBusyText(): string {
  return `端口 ${PORT} 被别的程序占用了，后端起不来。请把那边的程序关掉（或看看是不是已有一个 OwlAgent 在运行），`
    + '这边会自动隔一会儿重试，端口一空出来就会自己起来。';
}

/**
 * 信号（SIGINT/SIGTERM）路径的等作业上限（毫秒）：**默认 0＝不等**，显式配 OWLAGENT_SHUTDOWN_WAIT_MS 才等。
 * 为什么信号路径默认不等：Ctrl+C / kill 的语义历来就是「现在就停」，一按下去要能停下（从前是直接 exit(0)）。
 * 现在它照样立刻走完「排空 → 冲刷会话 → 收连接」——比从前只强不弱；要不要顺带等在跑的活，交给操作者显式配。
 * 「等在跑的活到检查点」的主场是**关停接口**（POST /system/shutdown，默认等 10 分钟）——停止脚本与监督器都走那条，
 * 用户点「停止」时该等的一定会等。
 */
function signalWaitMs(): number {
  const v = Number(process.env.OWLAGENT_SHUTDOWN_WAIT_MS);
  return Number.isFinite(v) && v >= 0 ? v : 0;
}

/** 等在跑的活归零；返回超时时仍在跑的条数（0＝已排空）。定时器全 unref，绝不因为等待而拖住进程。 */
function waitForJobsIdle(waitMs: number): Promise<number> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = (): void => {
      const n = activeWorkCount();
      if (n === 0) {
        resolve(0);
        return;
      }
      if (Date.now() - t0 >= waitMs) {
        resolve(n);
        return;
      }
      setTimeout(tick, 250).unref();
    };
    tick();
  });
}

function registerGracefulShutdown(server: http.Server, guard: ProcessGuard): void {
  let closing = false;
  /**
   * 关停一次（信号 / 关停接口 / 一键重启共用这一条路）。
   *  · reason==='loop-stall' ⇒ 退出码 86（T97 事件循环卡死专属码，与配置错 78 区分）；
   *  · reason==='restart-backend' ⇒ 退出码 71（T11 一键重启专属码）：非 0 才会被监督器拉起
   *    （用 0 就成了「一键停机」）；supervisor-policy.mjs 对 71 归档但 notify=false——
   *    取证照留（事后查得出那次重启前后发生过什么），但绝不当「异常退出」告警去打扰人。
   *  · mode==='graceful' ⇒ 先等在跑的活到检查点（最多 waitMs），绝不半路砍掉用户正在生成的东西。
   */
  const shutdown = async (reason: string, opts: { waitMs?: number; mode?: 'graceful' | 'now' } = {}): Promise<void> => {
    const code = reason === 'restart-backend' ? 71 : reason === 'loop-stall' ? 86 : 0;
    if (closing) return;
    closing = true;
    log.info(`收到 ${reason}，正在优雅关停…`);
    stopMemoryMonitor();
    stopDiskMonitor();
    stopLoopWatchdog(); // 已在有序关停途中，绝不让看门狗把「正在退出」当成卡死再补一刀
    logMemoryHighWater(); // 留一条"这次运行内存到过多高"的回顾，供排障参照
    const finish = (): void => {
      try {
        flushAllConversations(); // 最后一道会话冲刷：任何退出路径都不许丢最后一次持久化
      } catch {
        /* 兜底冲刷失败绝不挡退出 */
      }
      leaveExitNote(code);
      guard.release();
      process.exit(code);
    };
    try {
      // 等在跑的活到检查点（铁律 0：不以「截断」替代「本来能完成的活」）。
      if (opts.mode !== 'now' && opts.waitMs && opts.waitMs > 0) {
        const left = await waitForJobsIdle(opts.waitMs);
        if (left > 0) log.warn(`关停等待超时，仍有 ${left} 个活在跑——按调用方要求继续退出`);
      }
    } catch {
      /* 等待环节出错绝不挡关停 */
    }
    // 兜底闹钟**在等作业之后**才起：否则 5 秒就把「等作业到检查点」掐断，等于没等。
    //   刻意**不 unref**：它得能兜住「server.close 回调永远不来」那一路，并保证按 code 退出——
    //   一键重启必须是非 0 才会被监督器拉起，让事件循环自然排空退成 0 就成了「一键停机」。
    //   正常路径下 server.close 回调一到就 clearTimeout + 立刻退出，这个引用一秒也不会多留。
    const bail = setTimeout(finish, 5000);
    try {
      // 运行作用域排空（第二份方案 7.1）：先停跳所有登记的后台定时器/扫描器/调度器（逆序），再收 HTTP 连接——
      //   「先停止接单、再排空、后释放」；尽力而为、单项失败不连累、绝不拖住退出。
      const rep = await drainAllScopes();
      log.info(`运行作用域已排空（${rep.map((x) => `${x.name}:${x.released}`).join(' · ') || '无登记'}）`);
    } catch {
      /* 排空失败绝不挡退出 */
    }
    try {
      flushAllConversations();
    } catch {
      /* 冲刷失败绝不挡退出 */
    }
    server.close(() => {
      clearTimeout(bail);
      log.info('已关停');
      // 最后一个在途请求可能在前一次冲刷之后才完成写入。
      finish();
    });
    // SSE/长轮询会把 keep-alive 连接吊住，server.close 的回调可能永远不来 → 退出耗时踩满兜底闹钟。
    //   先收空闲连接，1.5s 后仍未关完则收全部（只影响「正在关停的这一刻」的连接，不改变任何运行期行为）。
    server.closeIdleConnections?.();
    setTimeout(() => server.closeAllConnections?.(), 1500).unref();
  };
  // 关停接口 / 一键重启经运行作用域登记的这一处发起，绝不各写一套退出路径。
  registerShutdownHandler((mode, waitMs, reason) => shutdown(reason, { mode, waitMs }));
  const onSignal = (sig: string) => (): void => {
    if (closing) {
      // 第二次 Ctrl+C / 第二个 TERM＝用户明确要求「马上停」：不再等作业，立刻冲刷退出（保留「按两下就停」的老手感）。
      log.warn(`再次收到 ${sig}，不再等在跑的活，立刻冲刷退出`);
      try {
        flushAllConversations();
      } catch {
        /* 冲刷失败不挡退出 */
      }
      leaveExitNote(0);
      guard.release();
      process.exit(0);
    }
    void shutdown(sig, { mode: 'graceful', waitMs: signalWaitMs() });
  };
  process.on('SIGINT', onSignal('SIGINT'));
  process.on('SIGTERM', onSignal('SIGTERM'));
  // macOS / Linux 关掉终端窗口发的是 SIGHUP：不接就是当场结束，会话最后几秒来不及落盘。
  if (process.platform !== 'win32') process.on('SIGHUP', onSignal('SIGHUP'));
}

/**
 * 正常关停前留一张字条（退出码）。监督器中途换过的话，新监督器不是本进程的父进程，拿不到退出码——
 * 没有这张字条，一次「一键重启」或正常停止都会被它记成异常退出（见 scripts/supervisor.mjs 的 adoptBackend）。
 */
function leaveExitNote(code: number): void {
  try {
    fs.writeFileSync(path.join(resolveAppDataRoot(), 'exit-intent.json'), JSON.stringify({ pid: process.pid, code, at: Date.now() }));
  } catch {
    /* 留不下字条绝不挡退出 */
  }
}

/**
 * 良性异常不退进程（血泪第 14 条）：
 * 流式/代理转发时客户端断连导致的 ECONNRESET/EPIPE 等只记日志，绝不让主服务崩退——
 * 否则崩退→被拉起→中途用户数据半写→数据回滚事故。
 *
 * 非良性（真·致命）异常则**退进程交 supervisor 重启**（用户 2026-08-11）：先前一律只 log 不退，
 * 会留下「进程还活着、但内部状态已损坏」的僵尸后端——因为进程没死，vbs supervisor 不会自愈重启，
 * 表现为「服务在、功能却异常」，比干脆重启更难排查。当年「半写数据回滚」的血泪教训，根因是**当时写盘非原子**；
 * 如今所有状态 store 都走同步原子写（safe-store.ts：writeFileSync+renameSync，单线程下要么整写完、要么没开始，
 * 绝不半写），故"崩退→重启"不再有半写风险——此时重启一个干净进程，才是对的。exit(70) 前留极短延时让日志落盘。
 */
function installGlobalSafetyNet(): void {
  // 良性清单（BUG-26 复证 2026-08-20 补 EOF）：子进程快速退出时 stdin 的异步错误事件带
  // ERR_STREAM_DESTROYED / ERR_STREAM_WRITE_AFTER_END，Windows 上实测是 write EOF——
  // 单个对话的引擎早夭绝不值得全后端重启。
  // 清单唯一真源在 core/benign-errors.ts（门禁可钉）；安全网只是兜底，各 spawn 封装另有局部护栏。
  let fatalExiting = false;
  process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
    if (isBenignError(err)) {
      log.warn(`已忽略良性异常：${err.code}`);
      return;
    }
    // 真·致命异常：进程状态已不可信，记日志后退出（非 0），交 supervisor 重启一个干净进程。
    log.error('未捕获致命异常，退出交由 supervisor 重启', err);
    if (fatalExiting) return;
    fatalExiting = true;
    stopMemoryMonitor();
    stopDiskMonitor();
    stopLoopWatchdog(); // 正在有序崩退，看门狗到此为止（绝不在崩退路上再被硬杀一次）
    try {
      flushAllConversations(); // T94：崩退也先把会话同步落盘；冲刷失败绝不再抛（本就在致命路径上）
    } catch {
      /* 致命路径上的兜底冲刷失败只能认，绝不再抛第二个异常 */
    }
    setTimeout(() => process.exit(70), 300).unref(); // T11 致命档 70：极短延时让上面的 error 日志同步落盘，再退
  });
  process.on('unhandledRejection', (reason) => {
    log.error('未处理的 Promise 拒绝', reason);
  });
}
