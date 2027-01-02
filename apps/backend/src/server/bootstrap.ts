import { createRouteLoader, mountSplashProbe, waitForFrontend, yieldForHealthChecks } from './route-start.js';
import { lazyRouter } from './lazy-router.js';
import express, { type Express } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { readJsonSafe, sweepAtomicLeftovers, writeTextAtomic } from '../core/safe-store.js';
import { registerScope } from '../core/runtime-scope.js';
import { completeProcessPath } from '../core/platform/path-env.js';
import { platformHints } from '../core/platform/hints.js';
import { registerJobsProbe, activeWorkCount, backgroundWorkCount } from '../runtime/inflight.js'; // T94：关停判据的作业面探针；T97：/api/health 的 busy 唯一真源
import { createTaskAwakeGuard, type AwakeState } from '../runtime/task-awake.js';
import { loopHeartbeatAgeMs } from '../runtime/loop-watchdog.js'; // T97：事件循环心跳龄
import { buildSample, memTier, type MemTier } from '../core/memory-monitor.js'; // T97：内存档位
import { diskSnapshot, setDiskRootsExtra } from '../core/disk-monitor.js';
import { gzipApiMiddleware } from '../core/gzip.js';
import { cacheControlFor } from '../core/static-cache.js';
import { servePdfWorker } from '../core/pdf-worker.js';
import { runningTasksReason } from '../core/task-store.js';
import { swallowStats, swallowedTotal } from '../core/swallow.js'; // T133：磁盘低水位（30 秒缓存在模块内，健康接口直读，零新增定时器）
import { ProcessGuard, readSupervisorLock, supervisorMissing } from '../runtime/process-guard.js'; // T91：外层监督器心跳看护（同一处真源）
import { autostartTaskState } from '../runtime/autostart-probe.js'; // 开机自启状态（探针登记在 chat/system-routes）
import { checkAutostartNudge } from '../runtime/autostart-nudge.js'; // 开机自启没打开 → 收件箱提醒一次（2026-09-20）
import { loadLastAbnormalExit, lastAbnormalExit } from '../runtime/last-exit.js'; // ★T11：上一次异常退出（监督器写的 diagnostics/last-exit.json）
import { initProxyConfig } from '../core/proxy.js'; // 界面可配代理（启动时加载管理员显式配置）
import { setInternalToken, internalTokenOk } from '../core/internal-token.js';
import { renewFileLease } from '../runtime/file-lease.js';
import * as alerts from '../core/alerts.js'; // ★T143 系统健康事件总线
import { initAlerts, setAlertSink, consumeQueueFile } from '../core/alerts.js';
import { initVpn, networkConfigInvalidator } from '../net/vpn.js'; // VPN 直连（启动时按存档配置自动重连回环桥）；恢复收口：代理 / VPN 节点换了如实说重启一次
import v8 from 'node:v8';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import type { DataRoots } from '../config/paths.js';
import { isPublicMode } from '../config/paths.js';
import { sweepDeliveries } from '../chat/deliveries-sweep.js';
import { createLogger, initFileLog, getLogDir } from '../core/logger.js';
import type { AuthService } from '../auth/service.js';
import { attachAuth, auditImpersonation } from '../auth/middleware.js';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { sharedEngineGate } from '../core/fair-gate.js';
import { Vault, setActiveVault, vaultInvalidator } from '../core/vault.js';
import type { PendingDeliverMeta } from '../jobs/pending-delivery.js';
import { PersonaStore } from '../personas/store.js';
import type { RestoreSummary } from '../seed/seeder.js';
import { buildProviders, engineDirectory, resolveEnginePython, runEngineChatText } from '../core/engine-run.js'; // 「技能匹配方式·对话大模型」复用引擎单次对话判定
import type { ChannelProducts, PendingProductRef } from '../channels/channel-products.js';
import { bodyPolicy, PUBLIC_BODY_ROUTES } from './body-policy.js'; // 请求体分级解析（P0-3：未登录不解析大包）
import { createPrebodyAuth, getPrebodyAuth } from './prebody-auth.js';
import { readBuildInfo } from '../selfcheck/build-info.js'; // 构建时记下的提交号与最近升级记录（安装包没有代码仓库时用·2026-09-27）
import { registerInvalidator, registerKeyReloader, restoreGate, invalidateAllStores, hotReloadWorkspaces } from '../storage/invalidate.js';
import { ApiServiceStore } from '../apiservice/store.js';
import { MediaStore } from '../media/store.js';
import { isLocalPeer } from './proxy-protocol.js';

const log = createLogger('server');

// 运行作用域（第二份方案 7.1 落地·2026-08-22）：本模块的进程级定时器全部登记进核心作用域——
// 关停时统一排空、可验证释放。scopedInterval 返回原生定时器（行为分毫不变），只是多了「何时释放」的登记。
const coreScope = registerScope('core-bootstrap');
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

let ready = false;
export function markReady(): void {
  ready = true;
}
export function isReady(): boolean {
  return ready;
}

/**
 * 第①段最小应用：健康端点 + 启动页 + 静态托管。
 *
 * 路由注册顺序（03 篇硬要求）：
 *   公开路由(健康) → [后续：鉴权 → 权限 → 公开收紧 → 受保护路由] → [后续：兜底反向代理(必须最后)] → 静态托管 + SPA 回退
 * 所有自定义接口都必须在“兜底反向代理”之前注册，否则会被代理抢走。
 */
export function createMinimalApp(roots: DataRoots, auth: AuthService) {
  const context = createHttpSurface(roots, auth);
  const loadRoutes = createRouteLoader(context.app, () => mountBusinessRoutes(context));
  // 在监听前读一次版本，业务文件装配完成后再对外确认。换版程序可能在拿到版本后立即移走旧目录。
  if (context.versionInfo) context.app.get('/api/version', (_req, res) => { res.json(context.versionInfo); });
  return { app: context.app, loadRoutes };
}

function createHttpSurface(roots: DataRoots, auth: AuthService) {
  // —— 运行日志落盘（05 篇模块 13）：开启按天写文件到应用数据根下的 logs/，供"运行日志"端点读取排障。
  //     必须在 logs 路由挂载前开启；早于此创建的 logger 也会在开启后开始落盘（emit 每次读模块级 sink）。
  initFileLog(path.join(roots.appDataRoot, 'logs'));
  completeProcessPath(); // macOS / Linux：从启动台、自启拉起时 PATH 太短，补上常见安装位置（排在任何子进程之前）
  for (const dir of roots.wideOpen ?? []) {
    log.warn(`数据目录 ${dir} 同机的其他用户也能进，里面有会话记录和密钥——这个位置是你自己指定的，程序没有改它的权限；不需要共用的话请执行 chmod 700 "${dir}"`);
  }
  initAlerts(roots.appDataRoot); // ★T143 系统健康事件总线（密钥失效/节点宕/崩溃…一处收拢·择优触达到人）
  // ★T108 保险库必须先于「网络凭据」就位：代理/VPN 的凭据要经它加密落盘、也要靠它解回来
  //   （此前 new Vault 排在本函数 200 多行之后，initProxyConfig/initVpn 根本拿不到它）。全进程只建这一个实例——
  //   坏钥场景下第二次构造会把第一次刚保留的 .corrupt-* 再处理一遍，且两把内存钥不一致。
  const vault = new Vault(roots.appDataRoot);
  setActiveVault(vault);
  if (vault.corruptNotice) {
    log.error(`⚠️ 密钥保险库：${vault.corruptNotice}`);
    // 走 T143 告警总线（网页收件箱必落 + 择优 IM + /api/health 亮红）——启动期通道还没接上时会排队，
    // setAlertSink 接通后补推，绝不丢。
    alerts.raise('vault:key', 'error', `⚠️ 密钥保险库出问题了：${vault.corruptNotice}`, { fp: vault.corruptNotice.slice(0, 60) });
  } else {
    alerts.clear('vault:key'); // 恢复了就自动消失
  }
  initProxyConfig(roots.appDataRoot); // 界面可配代理（2026-09-01·云服务器海外访问闭环：管理员在「使用体验→网络代理」显式配，优先级最高、云端也生效）
  initVpn(roots.appDataRoot); // VPN 直连：按存档 vless 配置自动重连回环桥（连不上如实记错并清掉死代理）
  // ★恢复收口（2026-09-15）：一键恢复 / 交接包把别的机器的 .vault-key 换进来后，内存里还是本机旧钥——模型密钥 / 渠道凭据 / MCP /
  //   大数据密钥全部静默解不开，回执却说「无需重启」。保险库登记在所有热加载项的最前（后面各件读到的密文都得先有对的钥）；
  //   代理 / VPN 节点运行中不当场切换（掐断正在用的出海通道比重启一次更伤），盘上换了就如实说「重启一次即生效」。
  registerInvalidator(vaultInvalidator(vault));
  registerInvalidator(networkConfigInvalidator());

  const app = express();
  app.disable('x-powered-by'); // 不泄露技术底座

  // —— 公开（未登录可达）路由的请求体小上限（T104）——
  //    这四条在鉴权之前就能被任何人打到，没必要给它们 100MB 的解析预算：一个 10MB 的登录体就能白吃内存。
  //    先解析者胜（body-parser 见 req._body 已置位即跳过），所以下面那道全局 100mb 解析器对它们不再生效；
  //    有效 API Key、内部票、守卫令牌与已登录路由照旧 OWLAGENT_MAX_BODY（默认 100mb）——
  //    接口密钥通道传大图的既有能力一分不减；/api/channels 由登录态取得大包资格。
  //    需要放宽（极端定制场景）用 OWLAGENT_PUBLIC_BODY，例如 '256kb'：只加可调项，不加不可调的天花板。
  app.use(PUBLIC_BODY_ROUTES, express.json({ limit: process.env.OWLAGENT_PUBLIC_BODY || '64kb' }));
  app.use(PUBLIC_BODY_ROUTES, ((err: Error & { type?: string; status?: number }, _req, res, next) => {
    // 超限时给人话 JSON（express 默认错误处理器只回 HTML），前端能直接展示
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      res.status(413).json({ error: '请求体过大——登录/健康检查这类公开接口只接受小体请求' });
      return;
    }
    next(err);
  }) as express.ErrorRequestHandler);
  let localBuild: { version: string; buildAt?: string } = { version: '0.0.0' }; // 供「检查更新」比新旧（与 /api/version 同一口径）
  let versionInfo: (typeof localBuild & { product: string; commit?: string }) | undefined;
  // —— 当前版本（用户 2026-08-15「关于」页要看跑的是哪一版）：读 package.json 的 version，公开只读——
  //    排查「是不是没升级上」时，前端关于页/任何人都能一眼核对。
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(moduleDir, '..', '..', 'package.json'), 'utf8')) as { version?: string };
    // ★ 黑盒报告元建议（版本可追溯）：About 只显示 v0.1.0 证明不了「待测包包到哪一天」——
    //    补构建时间（dist 入口文件 mtime=构建时刻）+ commit（仓库版读 .git；安装包版没有就如实不带）。
    //    先用构建时写下的时刻：文件时间在复制、解压之后会变成那时的时间，拿它比新旧会一直说有新版。
    const build = readBuildInfo(path.join(moduleDir, '..'));
    let buildAt = build.builtAt;
    if (!buildAt) try {
      buildAt = new Date(fs.statSync(path.join(moduleDir, '..', 'index.js')).mtimeMs).toISOString();
    } catch { /* 拿不到就不带 */ }
    let commit = build.commit;
    if (!commit) {
      // 开发态（未生成 build-info.json）直接读 .git/HEAD 与对应引用文件，零子进程开销（不拉起 git.exe 拖慢冷启动）
      try {
        const gitDir = path.join(moduleDir, '..', '..', '..', '..', '.git');
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (head.startsWith('ref:')) {
          const refRel = head.slice(4).trim();
          const refFile = path.join(gitDir, refRel);
          if (fs.existsSync(refFile)) {
            commit = fs.readFileSync(refFile, 'utf8').trim().slice(0, 8);
          } else if (fs.existsSync(path.join(gitDir, 'packed-refs'))) {
            const line = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8').split('\n').find((l) => l.trim().endsWith(' ' + refRel));
            if (line) commit = line.trim().split(/\s+/)[0]?.slice(0, 8) || '';
          }
        } else if (/^[0-9a-f]{7,40}$/i.test(head)) {
          commit = head.slice(0, 8);
        }
      } catch { /* 非仓库环境不带即可 */ }
    }
    localBuild = { version: pkg.version || '0.0.0', buildAt: buildAt || undefined };
    versionInfo = { product: 'OwlAgent', ...localBuild, commit: commit || undefined };
  } catch {
    /* 读不到 package.json 就不挂该端点（绝不影响启动） */
  }

  // —— 写原子残留清扫（用户 2026-08-15）：writeJsonAtomic 崩溃留下的 <名>.tmp-<pid>-<ts> 没人清、会越攒越多；
  //    启动时把超过 24h 的残留下掉。这里只扫第一层（快）；分片存的对话、知识库等子目录放到监听之后再扫（见 runDeferredInit）。
  sweepAtomicLeftovers(roots.appDataRoot, 0);

  // 请求体解析放在**鉴权链之后**（2026-10-18 审查 P0-3）：未登录请求不解析大包，见下方 bodyPolicy。

  // —— 角色/人设存储：先于鉴权链创建，使 attachAuth 能按「当前选中角色」实时解析工作区键（⑧ 角色=独立工作区）——
  const personaStore = new PersonaStore(roots.appDataRoot);
  // 对外接口密钥库全进程仅此一份：前置校验、管理路由、OpenAI 兼容路由与账号级联吊销共用。
  const apiServiceStore = new ApiServiceStore(roots.appDataRoot);

  // —— 鉴权链：解析静态令牌/会话令牌/代登令牌 → 注入请求上下文(res.locals.auth，含 ⑧ workspaceKey)；不在此拒绝 ——
  app.use(attachAuth(auth, personaStore));
  // —— 模块F·代登强制留痕（§8.3）：紧跟鉴权链之后、各业务路由之前的全局唯一审计闸——代登态下的一切写操作都留痕，不可关闭 ——
  app.use(auditImpersonation);
  // 仅依赖请求头的凭据在大 JSON 前验证；有效结果写入请求上下文供下游复用。
  app.use(createPrebodyAuth({
    apiServiceStore,
    auth,
    verifyGuardToken: (token) => new ProcessGuard(roots.appDataRoot).verifyToken(token),
  }));
  // —— 请求体解析（P0-3 / P1-07）：已登录或已通过请求头校验才给 100mb；其余请求 0 解析。
  //    公开小体路由（登录/健康/版本）已由上面 64kb 那道处理，这里跳过。 ——
  const bigJson = express.json({ limit: process.env.OWLAGENT_MAX_BODY || '100mb' });
  app.use((req, res, next) => {
    const plan = bodyPolicy(req.path, !!getAuth(res), !!getPrebodyAuth(res));
    if (plan === 'skip') { next(); return; }
    bigJson(req, res, next);
  });

  // —— 公开路由：健康端点（供启动器/看门狗探活；第①段就要可用）——
  // ★ 四层健康（黑盒报告 BUG-03·RWR-O18）：alive（进程在跑）/ ready（可接收工作）/ deps_ready（引擎依赖就绪）/
  //   data_writable（数据根可写）——任何一层不健康都如实报，绝不把「活着」冒充「就绪」。
  //   既有字段（ok/ready/product/portable/ts）原样保留，看门狗与干净环境验证零影响。
  const depsReadyAtBoot = (() => {
    try {
      return fs.existsSync(path.join(engineDirectory(), 'owlagent_engine', 'cli.py'));
    } catch {
      return false;
    }
  })();
  // ★T11：监督器上一次记下的异常退出（<数据根>/diagnostics/last-exit.json）。启动时读一次进内存——
  //   code 非 0 且尚未确认才留着；/api/health 在确认之前**一直带**（谁探都看得见，绝不让某个探针先消费掉），
  //   POST /api/chat/system/last-exit/ack 之后不再带。读文件失败一律当「上次干净退出」，绝不挡启动。
  loadLastAbnormalExit(roots.appDataRoot);
  const mediaStore = new MediaStore(roots.appDataRoot);
  let dataWritableCache = { ok: false, at: 0 };
  let supCache = { missing: false, ageMs: -1, at: 0 }; // T91：监督器锁读数缓存（与数据可写探针同款 5 秒）
  // T97：内存档位缓存（同款 5 秒——探活频繁也不锤 process.memoryUsage()/v8.getHeapStatistics()）
  let memCache = { tier: 'normal' as MemTier, rssMB: 0, heapUsedMB: 0, heapLimitMB: 0, at: 0 };
  // 2026-10-18：知识库向量工作线程是否常驻（它常驻时整进程 RSS 高 ~700MB）——只读布尔，探活不拉起线程
  const probes = {
    routesReady: false,
    kvWorkerAlive: (): boolean => false,
    kvModelAlive: (): boolean => false,
    backgroundCount: (): number => 0,
    taskAwake: (): AwakeState => 'idle',
  };
  app.get('/api/health', (req, res) => {
    // 数据可写探针缓存 5 秒（探活频繁也不锤磁盘）
    if (Date.now() - dataWritableCache.at > 5000) {
      let okW = false;
      try {
        const probe = path.join(roots.appDataRoot, `.health-probe-${process.pid}`);
        fs.writeFileSync(probe, 'ok', 'utf8');
        fs.unlinkSync(probe);
        okW = true;
      } catch {
        okW = false;
      }
      dataWritableCache = { ok: okW, at: Date.now() };
    }
    // 监督器心跳看护（T91）：如实报「外层监督器还在不在」。同款 5 秒缓存（探活频繁也不锤磁盘）；
    //   没有锁文件＝这套环境没部署监督器（开发直跑/e2e/净室验证），一律不报失联，绝不新增误报噪声。
    if (Date.now() - supCache.at > 5000) {
      const s = readSupervisorLock(roots.appDataRoot);
      supCache = { missing: supervisorMissing(s), ageMs: s.ageMs, at: Date.now() };
    }
    // T97：内存档位与忙闲。busy 用 activeWorkCount()（inflight.ts 里钉死的唯一真源）——
    //   公平闸的名额数**另开一组键**平铺给运维看，绝不与作业数相加（相加会把网页对话重复计一遍、谎报一倍）。
    if (Date.now() - memCache.at > 5000) {
      const mu = process.memoryUsage();
      const smp = buildSample(mu.rss, mu.heapUsed, v8.getHeapStatistics().heap_size_limit);
      memCache = { tier: memTier(smp, os.totalmem()), rssMB: smp.rssMB, heapUsedMB: smp.heapUsedMB, heapLimitMB: smp.heapLimitMB, at: Date.now() };
    }
    const gate = sharedEngineGate().snapshot();
    const dk = diskSnapshot(); // T133：模块内 30 秒缓存，探活再频繁也不锤磁盘
    // 三个绝对 MB 数是运维信息：/api/health 是**未登录可达**的公开探针，云端匿名调用者不该拿到
    //   本机内存画像（安全红线不下调）。本机回环（且非公开模式）或已登录管理员才出；
    //   其余情况这三键不出现——粗粒度的 memTier/busy/loopHeartbeatAgeMs/engineGate 恒出，运维横幅照用。
    const loopback = isLocalPeer(req); // 真实来源（域名版经代理进来的外网请求不算本机·server/proxy-protocol.ts）
    const memDetail = (loopback && !isPublicMode()) || getAuth(res)?.role === 'admin';
    const depsReady = depsReadyAtBoot;
    const currentIssues = alerts.issues(); // 一次探活只读一次台账，让三项统计来自同一份记录。
    res.json({
      ok: true,
      ready,
      product: 'OwlAgent',
      portable: roots.portable,
      ts: Date.now(),
      alive: true,
      routes_ready: probes.routesReady,
      deps_ready: depsReady,
      data_writable: dataWritableCache.ok,
      mediaAvailable: mediaStore.storage.available(),
      healthy: ready && depsReady && dataWritableCache.ok,
      supervisorMissing: supCache.missing,
      supervisorHeartbeatAgeMs: supCache.ageMs,
      // T97：内存档位（normal/high/critical/rss-high）与忙闲，运维横幅与排障都读这几个。
      memTier: memCache.tier,
      ...(memDetail
        ? {
            rssMB: memCache.rssMB,
            heapUsedMB: memCache.heapUsedMB,
            heapLimitMB: memCache.heapLimitMB,
            kvWorker: probes.kvWorkerAlive(),
            kvModel: probes.kvModelAlive(),
            taskAwake: probes.taskAwake(),
            // 2026-10-19（审查 P2-5）：被静默吞掉的错误——次数最多的前 5 个原因 + 总数。
            //   与内存画像同一把 memDetail 闸：匿名探针拿不到（运维画像不外泄）。
            swallowed: swallowStats(5),
            swallowedTotal: swallowedTotal(),
          }
        : {}),
      busy: activeWorkCount(),
      // 有没有长任务在后台跑，大于 0 就是有。关停不等它们，所以和 busy 分开报；启动器换新版前两个数都要是 0 才自动重启。
      background: probes.backgroundCount(),
      engineGate: { active: gate.activeCount, waiting: gate.waitingCount, max: gate.maxConcurrency },
      // ★T133 磁盘低水位：粗粒度的 known/low/tier **恒出**（前端横幅只要这个 bool，不泄露任何数值）；
      //   数据目录绝对路径与容量数字是运维画像，与内存三个 MB 数**走同一把 memDetail 闸**——
      //   /api/health 是未登录可达的公开探针，云端匿名调用者不该拿到服务器盘的画像（安全红线不下调）。
      //   healthy **绝不**因 low 变 false：磁盘紧张只提醒、绝不拦任何写入（铁律 0）。
      disk: {
        known: dk.known,
        low: dk.low,
        tier: dk.tier,
        ...(memDetail
          ? {
              root: dk.samples[0]?.root ?? '',
              freeBytes: dk.samples[0]?.freeBytes ?? -1,
              totalBytes: dk.samples[0]?.totalBytes ?? -1,
              // 两个数据根不同盘时两条都给（同盘已在 mergeSamples 里去重），双盘布局下哪块盘满了都看得见
              roots: dk.samples.map((s) => ({ root: s.root, volume: s.volume, freeBytes: s.freeBytes, totalBytes: s.totalBytes, known: s.known })),
            }
          : {}),
      },
      // 「距主线程上一次心跳多久」。健康进程恒 ≤ 心跳周期（5s）；一个请求若刚好在长卡顿之后被处理，
      //   它会如实报出那个大数——那正是它的价值：事后能看出刚才卡过。看门狗没起时返回 -1，绝不用 0 冒充健康。
      loopHeartbeatAgeMs: loopHeartbeatAgeMs(),
      // ★T143：/api/health 是**未登录可达**的公开探针——这里只报「有几条、最高什么级别」，
      //   用户名 / 服务商名 / 错误原文一律不出现（明细走已鉴权、已按用户隔离的 GET /api/models/providers.issues）。
      issueCount: currentIssues.length,
      // 「还没有人点过知道了」的条数：顶栏那颗铃铛只认它。issueCount 照旧报**全部未解决**的条数
      //   （外部监控读的就是这个，绝不因为有人点了已读就变小）。
      issueUnread: currentIssues.filter((i) => !i.ackedAt).length,
      issueLevel: currentIssues.some((i) => i.level === 'error') ? 'error' : (currentIssues.length ? 'warn' : null),
      // ★T11：上一次异常退出。code/at/kind/label **恒出**——外部监控要的「上次到底有没有崩、崩在哪一档」
      //   一分不少；dir 是绝对磁盘路径、ranSec 是运行画像，**只对本机回环非公开模式或已登录管理员出**，
      //   与上面 rssMB / disk 数字同一把尺（memDetail），公开探针绝不吐本机目录结构（安全红线不下调）。
      ...(lastAbnormalExit()
        ? {
            lastAbnormalExit: {
              code: lastAbnormalExit()!.code,
              at: lastAbnormalExit()!.at,
              kind: lastAbnormalExit()!.kind,
              label: lastAbnormalExit()!.label,
              ...(memDetail ? { dir: lastAbnormalExit()!.dir, ranSec: lastAbnormalExit()!.ranSec } : {}),
            },
          }
        : {}),
    });
  });

  // —— 首启状态：是否已配置可用大模型（决定首屏走“配置引导”还是“对话”，15 篇）——
  app.get('/api/bootstrap/state', (_req, res) => {
    res.json({ ready, loginRequired: auth.publicMode });
  });

  return { app, roots, auth, personaStore, apiServiceStore, localBuild, versionInfo, vault, mediaStore, probes };
}

async function mountBusinessRoutes(context: ReturnType<typeof createHttpSurface>) {
  const { app, roots, auth, personaStore, apiServiceStore, localBuild, vault, mediaStore, probes } = context;
  // 整批导入依赖会让慢设备在监听后仍长时间无法响应探活。把本来就要用的模块分批加载。
  // 后面的业务模块复用同一份 ESM 缓存。完成装配之前，createRouteLoader 仍拦住全部业务请求。
  await import('../memory/store.js');
  await yieldForHealthChecks();
  await import('../chat/delivery.js');
  await yieldForHealthChecks();
  await import('../chat/routes.js');
  await yieldForHealthChecks();
  const {
    createAuthRouter, SuggestionStore, ModelStore, createChatRouter, resolveTaskOrigin, ChatJobManager,
    HarnessLessonStore, planOrphanJournalPrune, MemoryStore, runConsolidation, DiscoverStore, runDiscovery,
    collectSamples, indexTextOf, applyConsolidation, JobsStore, PendingDeliveryStore, HarvestStore,
    resolveJobWorkspace, JobScheduler, ExecutionAttemptStore, createJobExecutor, deliverJobFailure,
    resolveJobOutputRouting, makeFactorySeeder, SkillsStore, SKILL_LLM_TIMEOUT_MS, persistJudgeStateTo,
    refreshAllSubscribedSkills, embed, embedWith, REMOTE_EMBED_QUERY_TIMEOUT_MS, modelKeyForRun, usernameForWorkspaceKey, GroupChatStore,
    GroupMessagesStore, BigDataStore, ChannelsStore, ChannelMessagesStore, WechatGateway, markdownToPlain,
    DingtalkGateway, WecomGateway, FeishuGateway, GatewayAccessStore, channelProductCount, gwProductsToQueueRefs,
    GatewayOutageWatch, setActiveOutageWatch, PluginsStore, PresetStore, PanelPrefsStore, ToolSettingsStore,
    McpStore, KnowledgeStore, KnowledgeFactStore, setKnowledgeFactStore, KnowledgeVectorIndex, UpdateChecker,
    keyHealthStatus, seedDir, resolveKbEmbedding, rpaDataRoot, KbTaskStore, KbTaskManager, ChatlogTaskStore,
    ChatlogTaskManager, MaterialsTaskStore, MaterialsTaskManager, KbCompileTaskStore, KbCompileTaskManager,
    StudioJobsStore, StudioJobsManager, StudioProjectStore, StudioAuditStore, UploadStagingStore, LogsStore,
    tickBackup, setBackupNotifier, UsageStore, CustomerStore, createMediaGuard, mediaGoneFallback,
    registerMediaOwnerDirectory, CleanupStore, createCleanupRouter, OutputStore, ConversationStore, ScheduledInbox,
    MediaTaskStore, MediaTaskScanner,
  } = await import('./business-services.js');
  await yieldForHealthChecks();

  // —— 鉴权相关：登录/登出（公开）、当前用户（需登录）——
  //   登录成功钩子（模块 A·云端每个普通用户首登出厂播种）：此处 store 尚未建，用后绑的 seedAccountHook 兜住
  //   （登录是运行时事件，远晚于 bootstrap 完成，stores/seeder 早已就位）。幂等、fire-and-forget、绝不连累登录。
  let seedAccountHook: ((username: string) => void) | undefined;
  const modelStore = new ModelStore(roots.appDataRoot, vault);
  app.use('/api/auth', createAuthRouter(auth, (u) => seedAccountHook?.(u),
    (u) => modelStore.hasModel(personaStore.activeWorkspaceKey(u) || u)));

  // —— 首屏个性化快捷建议（按用户使用习惯，随用随学，按用户隔离）——
  const suggestions = new SuggestionStore(roots.appDataRoot);
  app.get('/api/home/suggestions', requireAuth, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ items: suggestions.top(a.username, 6) });
  });
  app.post('/api/home/suggestions/use', requireAuth, (req, res) => {
    const a = getAuth(res)!;
    suggestions.record(a.username, String(req.body?.text ?? ''));
    res.json({ ok: true });
  });

  // —— 模型与服务商配置（保存/列出/测连通/默认/状态；按用户隔离、Key 加密）——
  //   保险库在本函数开头就建好并注册成真源了（T108：代理/VPN 凭据也要用它），这里**绝不能再 new 一个**。
  // 共享模型（用户 2026-06-30）：传入 personaStore + 账户库，用于枚举/校验共享对象（我的其他角色 / 其他用户的全部角色）。
  app.use('/api/models', lazyRouter(async () => (await import('../models/routes.js')).createModelsRouter(modelStore, personaStore, auth.accounts)));

  // —— 用量统计（步骤4）：生成作业完成时按用户/模型记账；按用户隔离 ——
  const usageStore = new UsageStore(roots.appDataRoot);

  // 客户档案（T81 工作区即客户·2026-09-04）：客户=账号，档案挂 username 级；用量/用户分析共用它补客户名
  const customerStore = new CustomerStore(roots.appDataRoot);
  app.use('/api/usage', lazyRouter(async () => (await import('../usage/routes.js')).createUsageRouter(usageStore, auth.accounts, customerStore, personaStore))); // T131：读侧把老的角色键通道账折算回客户行
  // 2026-10-19（审查）：API 响应 gzip——真机 /api/chat/conversations 一次 6.96 MB，gzip 后 2.1 MB。
  //   只压文本类、流式（SSE）原样直通，详见 core/gzip.ts 的口径说明。
  app.use('/api', gzipApiMiddleware());
  app.use('/api/customers', lazyRouter(async () => (await import('../customers/routes.js')).createCustomersRouter(customerStore, auth.accounts, { appDataRoot: roots.appDataRoot, personas: personaStore }))); // T82：交接导出要数据根+角色库

  // —— 媒体（生成图）本地硬盘存储 + 同源静态托管：高清原图存盘，对话只引用小 URL ——
  // 2026-10-18：媒体目录可能是 junction 到另一块盘——把它也纳入磁盘看护，否则那块盘满了没人知道
  setDiskRootsExtra([mediaStore.directory]);
  // 上传（POST /upload，鉴权）：把历史遗留在浏览器里的大图迁移到硬盘。
  app.use('/api/media', lazyRouter(async () => (await import('../media/routes.js')).createMediaRouter(mediaStore)));
  // 下载安全闸（08#28 铁律·下载三道闸）：白名单(只放媒体四类) + 属主(公开模式按角色目录隔离·越权403) + 机密黑名单。
  //   夹在路由与静态托管之间；本地模式只做白名单/黑名单（对合法媒体零回归），公开模式再加属主校验。
  // 属主闸认「本人别名目录」（外部通道按工作区键落盘的图 / 文件·2026-09-17）：账号名录与各账号的全部工作区键从真账号库 + 角色库现取。
  // 同一份目录也注册给服务端媒体读取，下载与服务端出稿/转写不再各用一套属主口径。
  const mediaOwners = {
    accounts: () => auth.accounts.list().map((a) => ({ username: a.username, profileDir: a.profileDir, role: a.role })),
    workspaceKeysOf: (u: string) => personaStore.allWorkspaceKeys(u),
  };
  registerMediaOwnerDirectory(mediaStore, mediaOwners);
  app.use('/api/media', createMediaGuard(auth, mediaStore, mediaOwners));
  // 静态读取（GET <file>）：经上面安全闸放行后才真正发文件。
  app.use('/api/media', express.static(mediaStore.directory, { index: false, maxAge: '30d' }));
  // ★X-05（2026-09-12）：死链体面降级——文件已被清理/过期的合法媒体 URL 回一页人话（语义仍是 404，
  //   前端 onerror/缓存/计数全照旧；实现在 media/guard.ts 的 mediaGoneFallback，单测直接打它）。
  app.use('/api/media', mediaGoneFallback);
  // 经验账本（Harness² 借鉴·2026-10-19）：只记确定性信号、只给编程轮注入、注入内容在「依据来源·经验」可见；查看/删除走 /api/harness。
  const lessonStore = new HarnessLessonStore(roots.appDataRoot);
  app.use('/api/harness', lazyRouter(async () => (await import('../harness/routes.js')).createHarnessRouter(lessonStore)));

  // —— 对话：取配置 + 长期记忆 → 启动引擎智能体 → SSE 流式透传；记忆回写 + 用量记账 + 生成图落盘 ——
  // OutputStore：生成图落盘时持久记下「对话↔图」，前端加载时据此自愈丢失的图链接（不再依赖浏览器及时写盘）。
  const memoryStore = new MemoryStore(roots.appDataRoot);
  // 记忆·**本地固定嵌入**注入（bge-small-zh·进程内·本地·零额度·懒加载）：给**近义去重**（近义重复体检 / AI 自动记的写入闸）用——
  //   其判重靠**绝对阈值** NEARDUP_COSINE、按本地坐标系调校，换云端向量模型余弦分布不同、阈值会失准，故写死本地、**不**随换源开关走。
  //   （也兼作语义召回在「未注入嵌入源解析器」时的本地回落。）
  memoryStore.setEmbedder((texts) => embed(texts));
  // 记忆整并（2026-09-21·优化清单第 5 条「记忆满了整并不淘汰」）：找组＝#432 近义重复体检（向量 / 文字）；合成句由**这个工作区自己的模型链**写
  //   （modelKeyForRun：角色没配模型就回落账号的，与技能匹配同一把尺），走后台纯文字加工 lane；落库＝archive.applyConsolidation（原句归档、可恢复）。
  //   没模型 / 模型没答上来 / 合成句丢了硬信息 → 那组一字不动、如实写进回执（runConsolidation 内部守卫）。
  const consolidateMemory = (workspaceKey: string) =>
    runConsolidation({
      groups: async () => (await memoryStore.findNearDuplicates(workspaceKey)).groups.map((g) => ({ kind: g.kind, items: g.items.map((it) => ({ at: it.at, text: it.text })) })),
      ask: async (system, user) => {
        const providers = buildProviders(modelStore, modelKeyForRun(modelStore, workspaceKey, { personas: personaStore }));
        if (!providers.length) throw new Error('还没配置可用模型');
        // 90s：模型正常几秒就答完；连不上的模型让引擎值守重试链试满会顶到这个数——必须比前端默认 120s 止损短，否则面板等不到「没答上来」那句如实回执
        const r = await runEngineChatText({ providers, messages: [{ role: 'user', content: `${system}\n\n${user}` }], plainText: true }, { timeoutMs: 90_000, lane: 'batch' });
        if (r.error) throw new Error(r.error);
        return r.text || '';
      },
      apply: (kind, ats, text) => memoryStore.withUser(workspaceKey, (u) => applyConsolidation(u, kind, ats, text)),
    });
  // 存储满了溢出归档之后，后台顺手整并一次（防抖 5s·同一工作区 10 分钟最多一次·fire-and-forget·失败静默）——把意思相同的合并腾位，
  //   下次再记就不用再溢出；归档那几条已经安全落盘，整并只是锦上添花，跑不成也不丢任何东西。
  const consolidateTimers = new Map<string, NodeJS.Timeout>();
  const consolidateLastAt = new Map<string, number>();
  memoryStore.onOverflow = (workspaceKey) => {
    if (Date.now() - (consolidateLastAt.get(workspaceKey) || 0) < 10 * 60_000) return;
    const prev = consolidateTimers.get(workspaceKey);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      consolidateTimers.delete(workspaceKey);
      consolidateLastAt.set(workspaceKey, Date.now());
      consolidateMemory(workspaceKey).then((r) => log.info(`记忆溢出后后台整并（${workspaceKey}）：${r.note}`)).catch((e) => log.warn(`记忆后台整并失败（${workspaceKey}）：${(e as Error).message}`));
    }, 5000);
    t.unref?.();
    consolidateTimers.set(workspaceKey, t);
  };
  // 记忆二·语义/融合**召回**（renderBlockAuto）自 2026-07-06 起同吃「模型面板·向量指派」这把开关（升级需求·开发文档第三章「记忆二」）：
  //   配了云端向量模型，就把**每轮召回**的嵌入摊给云端（解决云端上百人并发时本地向量排队、等待久），没配/被删一律诚实回内置本地——
  //   与知识库检索、技能匹配·向量档**同一把** resolveKbEmbedding、embedWith 按源分发（一处切、三处一起走）。召回按相对相似度排序、不吃绝对阈值，
  //   故换坐标系仍稳（与近义去重的绝对阈值判重两码事）；与用户所选**对话**模型解耦（鲁棒一原样）。默认 keyword 档根本不调它；只有角色切到
  //   semantic/hybrid、且当轮有问题时才懒触发。sig 供 store 向量缓存按源隔离（换源即失效重算·跨源绝不混算）。失败/未就绪 → store 内部回落关键词（绝不卡死主对话）。
  memoryStore.setEmbeddingResolver((workspaceKey) => {
    const emb = resolveKbEmbedding(modelStore, workspaceKey);
    // 召回在对话这一轮里同步跑：远程嵌入用**交互查询**超时（20s）收紧——云端被并发压慢也绝不让对话干等，到点抛错 → store 内部回落关键词。
    return { sig: emb.sig, embed: (texts) => embedWith(emb, texts, REMOTE_EMBED_QUERY_TIMEOUT_MS) };
  });
  const outputStore = new OutputStore(roots.appDataRoot);
  // 会话历史服务端化：按用户落盘存对话，浏览器只缓存（换机/换浏览器/上云都不丢）。
  //   （2026-08-23：传入 mediaStore——落库前把消息里的内联 base64 图转存成媒体库文件+URL，
  //     会话库不再背几十 MB 内联图·刷新列表秒出（用户真机库 95MB·57MB 是内联图）。）
  const conversationStore = new ConversationStore(roots.appDataRoot, mediaStore);
  // 定时任务：按用户落盘存任务与运行历史 + 调度器（每分钟一跳、到点按用户时区调引擎跑任务、归档结果）。
  //   ★用户 2026-07-02「代办价值很小，并入定时任务」：口头交办的「待办」也落这里当**无计划的手动任务**（manual Job·排期中栏），
  //   未完成项每轮自动注入对话上下文——不再另建 TodoStore（同一份清单一处逻辑）。
  const jobsStore = new JobsStore(roots.appDataRoot);
  const pendingDelivery = new PendingDeliveryStore(roots.appDataRoot); // 定时任务产出"超窗排队、下次说话补发"队列
  // ★T141 启动期一次性过期归档：放太久的排队件按各自 TTL 移进归档（原文一个字没删、全在 pending-delivery.json 的
  //   archived 子树），用户下次开口只收一句「早前有 N 条产出放久了」的合并提示，绝不被几周前的陈货刷屏；
  //   他回一句「补发」就把原文全量取回，面板也能逐条查看/重新补发。
  try {
    const swept = pendingDelivery.sweepExpired();
    if (swept.archived) log.info(`补发队列启动清理：${swept.archived} 条放久了的排队件已移入归档（涉及 ${swept.users} 个队列·原文全部保留，用户回「补发」即可取回）`);
  } catch (e) {
    log.warn(`补发队列启动清理失败（不影响启动）：${(e as Error).message}`);
  }
  // 定时任务「到点结果送达对话」的实时收件箱：执行器把结果写进会话库后往这里塞一条，网页对话端轮询取走、当场弹到对话里。
  //   （T143 起也接系统告警 kind:'alert' —— 故提到这里建，好在网关接线时一起给告警总线用。）
  const scheduledInbox = new ScheduledInbox(roots.appDataRoot);
  const gatewayAccess = new GatewayAccessStore(roots.appDataRoot); // 06 篇 §五「配对/审批」：外部通道访问闸（默认全放行·零回归；仅拥有者切 allowlist 后才拦陌生人，防白嫖额度/防漏发主人产出）
  const harvestStore = new HarvestStore(roots.appDataRoot, { isAdminAccount: (n) => auth.accounts.findByUsername(n)?.role === 'admin' }); // 篇18§6 长任务采集仓（抓评论等增量去重落盘+断点续抓+分卷汇总）；T105：公开模式按账号分区，切公开模式前的旧裸目录只许管理员认领（只复制、旧件原样留着）
  // 内置浏览器「同机内部令牌」：引擎（同机子进程、经 env 继承 OWLAGENT_INTERNAL_TOKEN）将带此令牌调 /api/browser/* 驱动浏览器（无需登录态）。
  // 持久化到应用数据根（跨重启稳定、可脱机自验）；只授权 localhost 调浏览器、低敏感；只走请求头、绝不进 URL（隐私铁律）。
  try {
    const tokenFile = path.join(roots.appDataRoot, 'browser-internal-token');
    let internalToken = '';
    try {
      internalToken = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
      /* 文件不存在 → 下面生成 */
    }
    if (!internalToken) {
      internalToken = randomBytes(24).toString('hex');
      // 原子 + 0o600 落盘（用户 2026-08-11）：这是可代替登录调内置浏览器的内部令牌，应与 .token/.vault-key 同口径——
      //   走 writeTextAtomic(secret) 拿 0o600 权限（仅属主可读）+ 原子替换，不再明文 0o644 直写（避免同机其它用户读到令牌）。
      writeTextAtomic(tokenFile, internalToken, { secret: true });
    }
    setInternalToken(internalToken); // 只留内存，由 engineSpawnConfig 单独下发给引擎（见 core/internal-token.ts）
  } catch (e) {
    log.warn('内置浏览器内部令牌初始化失败（AI 驱动浏览器将不可用；人工面板不受影响）：' + (e as Error).message);
  }
  // jobScheduler 在各网关创建之后再建（其执行器要能把定时任务产出投递回触发通道，如个人微信）——见下方。
  // 角色/人设：personaStore 已在鉴权链前创建（供 attachAuth 解析工作区键 ⑧）；选中角色作 caller_system 注入对话。
  const skillsStore = new SkillsStore(roots.appDataRoot);
  // 「技能匹配方式」运行时依赖注入（用户 2026-06-29「关键词 / 向量大模型 / 对话大模型」）：
  //   · 向量大模型法 → 按账号解析「当前嵌入源」：模型面板·向量分页配了云端向量模型就用它、没配/被删/类型不支持
  //     回内置本地 bge-small-zh（与知识库检索**同一口径**·resolveKbEmbedding）；embedWith 按源分发做语义召回。
  //     用户 2026-07-06：配了云端向量模型，技能匹配·向量档也跟着走云端——上百人并发不再挤本地一台排队；
  //     桌面单机没配云端＝照旧本地即时。sig 供 store 的向量缓存按源隔离（换源即失效重算·跨源绝不混算）。
  //   · 对话大模型法 → 复用引擎单次对话(buildProviders 取该账号对话链 + runEngineChatText 跑一次、读 JSON 判定该用哪些技能)。
  //   两者都「按需懒触发」——默认 keyword 方式根本不调它们；只有用户把某角色切到向量/对话模型法、且当轮有问题时才走。
  //   任一失败/超时（SKILL_LLM_TIMEOUT_MS）→ store 内部 catch 回落关键词法（绝不卡死对话主流程）。
  //   T131：modelKey＝**当前角色的工作区键**（嵌入源/对话模型都跟着角色走，与对话本身同一套模型链）；
  //   该工作区一个模型都没配时由 modelKeyForRun 回落到拥有者账号——★铁律 0：绝不因为「切了个还没配模型的角色」
  //   就把向量法/对话模型法静默降级成关键词法、或把本该走云端的向量挤回本地。两边都没配才如实报「未配置」。
  skillsStore.setMatchDeps({
    resolveEmbed: (workspaceKey) => {
      const emb = resolveKbEmbedding(modelStore, modelKeyForRun(modelStore, workspaceKey, { personas: personaStore }));
      // 技能匹配在对话这一轮里同步跑：远程嵌入用**交互查询**超时（20s）收紧——云端被并发压慢也绝不卡死对话主流程，到点抛错 → tryVector 回落关键词。
      return { sig: emb.sig, embed: (texts) => embedWith(emb, texts, REMOTE_EMBED_QUERY_TIMEOUT_MS) };
    },
    llmComplete: async (modelKey, prompt, opts) => {
      const providers = buildProviders(modelStore, modelKeyForRun(modelStore, modelKey, { personas: personaStore }));
      if (!providers.length) return { text: '', error: '该工作区与其所属账号都未配置可用对话模型' };
      // ★用户 2026-08-21 明令「不要自作主张换模型」：内部判定（技能匹配/一键补齐）**永远用用户配置的模型链
      //   原顺序**，绝不挑快马、绝不前置别的服务商——多花的判定时间是用户自己选的模型的脾气，系统无权代选。
      //   只做参数级优化：判定是分类任务，全部卡压 effort=low（同一模型同一服务商、只是不思考）。
      // 2026-08-22 A/B 验尸临时撤除：effort=low 疑似让严格型裁判（glm-5.3）分类更保守→整批漏判。
      // const fastProviders = (providers as Array<Record<string, unknown>>).map((p) => ({ ...p, effort: 'low' }));
      // T117：判定活的「至少要吐这么多」——技能条数多时判定 JSON 会被**用户自己配小的** maxOutputTokens 截断，
      //   解析不出就白白回落关键词（能力被自己的参数掐掉）。这里**只升不降**地兜底：
      //   用户没配（0/未设）→ 保持不下发，走模型自家默认（逐字节零回归）；配了但装不下才抬到 need；
      //   配得比 need 还大 → 一动不动（绝不因为「统一给个值」反把用户的大上限压小）。
      const need = Number(opts?.minOutputTokens) || 0;
      const sized = need
        ? (providers as Array<Record<string, unknown>>).map((p) => {
            const cur = Number(p.maxOutputTokens) || 0;
            return cur > 0 && cur < need ? { ...p, maxOutputTokens: need } : p;
          })
        : providers;
      // T117：effort=low 透传给各通道（provider.effort）。★默认关：2026-08-22 的漏判嫌疑没洗清之前
      //   绝不悄悄恢复——恢复与否以「复跑同句样本、漏判率不高于当前」为准（待用户拍板）。
      const fastProviders =
        process.env.OWLAGENT_SKILL_JUDGE_LOW_EFFORT === '1'
          ? (sized as Array<Record<string, unknown>>).map((p) => ({ ...p, effort: 'low' }))
          : sized;
      // 超时按调用方意图取：匹配判定不传＝默认 20s 快路径；一键补齐传 180s 重活路径（绝不一个超时套两类活）。
      // plainText（2026-09-18）：后台纯文字加工——判定只要一个 JSON 数组、补齐只要一个 JSON 对象：不给工具、不带对话助手守则与
      //   工具指南（每次少喂约 6 万字，首响预算 5 秒内判完的机会大得多）；用户那句话里的「帮我搜一下 / 做个 PPT」也不会把判定带去真调工具。
      const r = await runEngineChatText({ providers: fastProviders, messages: [{ role: 'user', content: prompt }], plainText: true }, { timeoutMs: opts?.timeoutMs ?? SKILL_LLM_TIMEOUT_MS });
      // 判定失败的原话后面带上首选模型名（2026-09-27 两份自检：日志只写「引擎调用超时（>20s）」，看不出是哪个模型慢）
      const firstModel = String((fastProviders[0] as { model?: unknown } | undefined)?.model || '');
      return r.error && firstModel ? { ...r, error: `${r.error}（首选模型 ${firstModel}）` } : r;
    },
  });
  // 重启后仍记得「这个模型判得慢」：头几轮不再先干等满 5 秒才重新认出来（只记工作区键 / 次数 / 时刻·2026-09-27 本机自检 F-04）
  persistJudgeStateTo(path.join(roots.appDataRoot, 'skill-judge-state.json'));
  const mcpStore = new McpStore(roots.appDataRoot, vault); // MCP：先于 chat 路由创建，使对话 payload 能带上「已启用」MCP server 配置给引擎
  // 外部通道与微信网关：先于 chat 路由创建，使「网页端→微信」跨通道发送（chat 端命中"发到微信"
  // 意图时调网关主动推送最近产物）可拿到同一个网关实例。通道管理路由与轮询定时器仍在下方挂载/启动。
  const channelsStore = new ChannelsStore(roots.appDataRoot, vault);
  // 主数据只读预检必须先于网关创建、后台任务和模型迁移；事故现场不能被当成空库继续写。
  modelStore.assertReadable();
  channelsStore.assertReadable();
  // 对话记录存储：把通道收发文本落盘供「对话记录」查看（只存文本，绝不存 token/凭据）。
  const channelMessagesStore = new ChannelMessagesStore(roots.appDataRoot);
  // 微信收发网关：对已连接的个人微信通道长轮询收消息 → 调引擎 → 回发（防回环、错误退避、按用户隔离）。
  // 知识库（资料条目，权限 memory）：在 chat 路由 / 微信网关前创建，供「对话 RAG」按当前问题检索并注入引擎（无条目时对普通对话零影响）。
  const knowledgeStore = new KnowledgeStore(roots.appDataRoot);
  // 事实仓库·影子层（《知识库能力升级与优化方案》阶段1·2026-08-23）：接收条目级新增/更新/删除事件，
  //   建修订链+内容指纹+删除墓碑，只记录、绝不参与查询（影子模式·主链零影响）；启动时对历史条目一次性回填，
  //   回填后对账闭合（缺失/漂移 0）。后续「版本视图/回收站/精确引用」都读这层。
  const knowledgeFacts = new KnowledgeFactStore(roots.appDataRoot);
  knowledgeStore.onFactEvent((ev) => knowledgeFacts.handle(ev), (events) => knowledgeFacts.handleBatch(events));
  setKnowledgeFactStore(knowledgeFacts); // 统一知识网关接上事实仓库：七路入口的来源清单自动带「条目#第几版」锚点
  // 影子层回填/存量风险重估/启动对账——三件一次性重活挪到**监听之后**跑（秒开方案 6.6：大数据量用户曾在监听前
  //   被回填阻塞数十秒）。语义不变：影子模式只记录不查询、风险自检幂等只动标记、对账只出日志。
  //   由 heavyInit 在监听完成后调用（ready 语义不变——就绪仍等它跑完）。
  const runDeferredInit = async (): Promise<void> => {
    sweepAtomicLeftovers(roots.appDataRoot, 3);
    // 2026-10-19：这几步现在是「就绪」的前置（heavyInit 跑完才 markReady），但一直没量过各占多久——
    //   实测启动到 ready 约 2 秒，先加一行总账 + 每步耗时，下次一眼看出是谁把首屏拖住的（只记日志，不动语义）。
    const tDeferred = Date.now();
    const step = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      const t = Date.now();
      try {
        return await fn();
      } finally {
        log.info(`延迟初始化·${label}：${Date.now() - t}ms`);
      }
    };
    await step('影子层回填', () => knowledgeFacts.backfillFromStore(knowledgeStore));
    // §11.2 存量回填：风险检测上线前入库的老条目从没过检测器——启动时全量重估一遍（幂等·只动 risk 标记·有变化才落盘）。
    try {
      const riskTouched = await step('存量风险自检', () => knowledgeStore.reassessAllRisk());
      if (riskTouched) log.info(`知识库风险标记自检：${riskTouched} 条存量条目摘/挂旗（§11.2 只标记不拒收）`);
    } catch {
      /* 自检失败绝不影响启动 */
    }
    {
      const rec = knowledgeFacts.reconcile(knowledgeStore);
      const drift = rec.missingInFacts.length + rec.extraLiveDocs.length + rec.staleFingerprints.length;
      if (drift) log.warn(`事实仓库影子层对账未闭合（缺失 ${rec.missingInFacts.length}·多余 ${rec.extraLiveDocs.length}·指纹漂移 ${rec.staleFingerprints.length}）——主链不受影响，影子层随后续事件自愈`);
      else log.info(`事实仓库影子层就绪（对账闭合·${knowledgeFacts.stats().docs} 文档）`);
    }
    // ★磁盘只增不减治理（2026-08-30 真机体检：workspace 1949 个残留目录 / scratch 461MB 分段残留）——
    //   都是启动期一次性的尽力而为清理，任何失败绝不影响启动（对话还在的工作区/新分段一律不动）。
    try {
      await step('孤儿工作区清理', () => conversationStore.purgeOrphanWorkspaces());
      // 2026-10-20：对话删了、journal 还留着（真机体检 305 份 / 16MB）——只清「对话已不存在且够老（7 天）」的，
      //   现存对话的日志一份不动（排查还要用）。纯判定在 chat/journal-prune.ts，单测钉住边界。
      try {
        const plan = planOrphanJournalPrune(path.join(roots.appDataRoot, 'journals'), conversationStore.allIds(true));
        let removed = 0;
        for (const f of plan.files) {
          try { fs.unlinkSync(f); removed += 1; } catch { /* 单个删不掉就跳过 */ }
        }
        if (removed) log.info(`已清理 ${removed} 份孤儿会话日志（${(plan.bytes / 1048576).toFixed(1)}MB，对话已删且超过 7 天）`);
      } catch {
        /* 日志清理失败绝不影响启动 */
      }
    } catch {
      /* 孤儿工作区清理失败不影响启动（下次启动再试） */
    }
    try {
      const scratched = mediaStore.purgeStaleScratch();
      if (scratched > 0) log.info(`已清理 ${scratched} 个超过 24h 的转写分段残留（scratch）`);
    } catch {
      /* scratch 清理失败不影响启动 */
    }
    try {
      // ★T132 内容库回收：.content 里 nlink===1 的副本＝再没有任何名字引用的字节（进程被杀/断电漏 link、
      //   老版本删文件时还没有回收逻辑、绕过 deleteByUrl 的直删都会留下）。不传 profileDir＝**全库扫**
      //   （只扫一个用户等于别人的孤儿永远清不掉）；默认 60s 竞态缓冲，绝不误删刚落库还没来得及 link 的副本。
      const swept = mediaStore.sweepOrphanContent();
      if (swept.files > 0) log.info(`已回收 ${swept.files} 份无引用的内容库副本，释放 ${Math.round(swept.bytes / 1048576)}MB`);
    } catch {
      /* 内容库回收失败不影响启动 */
    }
    try {
      await conversationStore.purgeStalePendingUploads();
    } catch {
      /* 上传副本清理失败不影响启动（下次启动再试） */
    }
    log.info(`延迟初始化·合计：${Date.now() - tDeferred}ms（这几步在 markReady 之前，直接算进启动耗时）`);
  };
  // 知识库向量（语义）检索索引（用户 2026-06-13）：与 knowledgeStore 配对；开启后建/用向量、对话语义检索。启动一次性载入已有向量。
  const knowledgeVec = new KnowledgeVectorIndex(roots.appDataRoot);
  probes.kvWorkerAlive = () => knowledgeVec.hasWorker(); // 健康探针读取用（不触发拉起）
  probes.kvModelAlive = () => knowledgeVec.hasModel(); // 模型是否已加载（那 ~700MB 常驻的来源）
  // 两份模型合一（2026-09-22）：主线程上所有内置本地嵌入（记忆近义去重 / 技能签名与匹配 / 召回回落 / 技能自动发现）从此都送到
  //   这条工作线程算——主线程不再第二次加载同一个模型（裸量：加载即多占近 300 MB），ONNX 前向不再同步占住主事件循环；
  //   线程不可用时自动回落进程内算，能力不减（铁律 0）。
  knowledgeVec.adoptLocalEmbedding();
  // 存量向量补「标题前缀」（优化清单第 3 条·2026-09-21）：新建 / 改动的条目从此都按 indexTextOf（【标题】\n 正文）建向量，
  //   但存量向量还是没标题的老正文——开机 60 秒后在后台逐个工作区重建一遍（只做**内置本地模型**且开了向量检索的工作区：
  //   本地算零额度；云端向量源重建要按量计费，刻意不自动碰，新条目照样带标题、混着也能用）。做完一个记一个到
  //   knowledge-vectors/_titled.json，下次开机不重做；中途失败下次接着；一次只跑一个工作区、条与条之间让出事件循环。
  {
    const titledFile = path.join(roots.appDataRoot, 'knowledge-vectors', '_titled.json');
    const readTitled = (): Record<string, number> => {
      try {
        return JSON.parse(fs.readFileSync(titledFile, 'utf8')) as Record<string, number>;
      } catch {
        return {};
      }
    };
    const wsFromVecFile = (name: string): string | null => {
      if (!name.endsWith('.json') || name.startsWith('_')) return null;
      try {
        return Buffer.from(name.slice(0, -5), 'base64url').toString('utf8');
      } catch {
        return null;
      }
    };
    const sigOf = (file: string): string => {
      try {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(512);
        const n = fs.readSync(fd, buf, 0, 512, 0);
        fs.closeSync(fd);
        const m = /"sig"\s*:\s*"([^"]*)"/.exec(buf.subarray(0, n).toString('utf8'));
        return m ? m[1] : '';
      } catch {
        return '';
      }
    };
    const t = setTimeout(async () => {
      try {
        const dir = path.join(roots.appDataRoot, 'knowledge-vectors');
        if (!fs.existsSync(dir)) return;
        const done = readTitled();
        for (const name of fs.readdirSync(dir)) {
          const ws = wsFromVecFile(name);
          if (!ws || done[ws]) continue;
          const sig = sigOf(path.join(dir, name));
          if (sig && !sig.startsWith('local:')) continue; // 云端向量源：不自动重建（按量计费）
          if (!knowledgeStore.isVectorEnabled(ws)) continue;
          const entries = knowledgeStore.list(ws).entries.filter((e) => e.enabled !== false);
          let ok = 0;
          for (const e of entries) {
            try {
              await knowledgeVec.indexEntry(ws, e.id, indexTextOf(e.title, e.content));
              ok += 1;
            } catch {
              /* 单条建不成：跳过，整体不作数（下次开机重来） */
            }
            await new Promise((r) => setImmediate(r));
          }
          if (ok === entries.length) {
            done[ws] = Date.now();
            try {
              fs.writeFileSync(titledFile, JSON.stringify(done, null, 1), 'utf8');
            } catch {
              /* 记不下就下次再做一遍（幂等） */
            }
            log.info(`知识库向量已按「标题前缀」重建：工作区 ${ws}，${ok} 条`);
          } else {
            log.warn(`知识库向量「标题前缀」重建未完成：工作区 ${ws}，${ok}/${entries.length} 条（下次开机接着）`);
          }
        }
      } catch (e) {
        log.warn('知识库向量「标题前缀」后台重建出错（下次开机重试）：' + (e as Error).message);
      }
    }, 60_000);
    t.unref?.();
  }
  // 向量模型可切换（用户 2026-07-03）：注入"按工作区取当前嵌入源"的解析器——模型面板·向量分页选了云端
  // 嵌入模型就用它，没选/服务商被删/类型不支持一律回内置本地 bge-small-zh。知识库检索、技能匹配·向量档、
  // 记忆语义召回（2026-07-06 起对齐·见上 memoryStore.setEmbeddingResolver）三处都吃这**同一把** resolveKbEmbedding；
  // 记忆·近义去重例外——按本地阈值调校仍固定本地（见上 memoryStore.setEmbedder）。都只在**显式配了云端向量模型**时才走云端。
  knowledgeVec.setEmbeddingResolver((workspaceKey) => resolveKbEmbedding(modelStore, workspaceKey));
  // 推迟到首屏监听与静态资源加载之后再异步拉起向量工作线程，避免开机冷盘期与主线程争抢磁盘读取和杀软扫描
  setTimeout(() => { void knowledgeVec.ensureLoaded(); }, 4_000).unref();
  // ★T110 热加载登记（唯一真源在 storage/invalidate.ts）：一键恢复 / 交接包导入把盘上数据整份换掉后，
  //   这几件持内存态的组件要立刻刷一遍，运行中的进程才能当场用上新数据——回执才敢说「无需重启」。
  //   ★已核实（2026-09-05）：memory/skills/personas/models/usage/channels-messages 六个 store 早已是 mtime+size
  //   缓存、文件真变自动重读；jobs/audit/customers/outputs/bigdata 压根没有读缓存——**都不需要登记**，
  //   真正需要的只有下面三件（别为了凑数给没缓存的 store 加空方法）。
  registerInvalidator({ name: '知识库', run: () => knowledgeStore.invalidate() });
  // X-04（2026-09-16）对话库按会话分片：一键恢复 / 交接导入换掉数据根后以盘上为准重读（盘上没被整目录换掉时先冲下内存里别人的待落盘改动，一条不丢）
  registerInvalidator({ name: '对话库', run: () => conversationStore.invalidate() });
  registerInvalidator({ name: '知识库向量索引', run: async (replaced) => { if (replaced) await knowledgeVec.stopBuilding(); return knowledgeVec.invalidateAll(); } });
  registerInvalidator({ name: '知识库影子事实层', run: () => knowledgeFacts.reload() });
  // 按工作区键逐个刷（交接包导入用）：只动导进来的那几个键，其它客户的索引一字不碰。
  //   reloadUser 返回 -1＝那个键的向量文件真读不动（0 是「本来就没有」，属正常）→ 抛出去，
  //   回执才会如实说「没能热加载·重启一次即可」，绝不把读失败当成功报。
  registerKeyReloader({
    name: '知识库向量索引',
    run: async (ws) => {
      if ((await knowledgeVec.reloadUser(ws)) < 0) throw new Error(`工作区「${ws}」的向量文件没读成`);
    },
  });
  // 交接包不含影子事实层日志——导入的知识条目补建首版修订（幂等，重复导入不翻倍）。
  //   与键无关（一遍就把全库都回填了）→ oncePerBatch，别按键数把整个知识库重扫好几遍。
  registerKeyReloader({ name: '知识库影子事实层', oncePerBatch: true, run: async () => { await knowledgeFacts.backfillFromStore(knowledgeStore); } });
  // 「本机文件夹批量整理→知识库」长任务（篇18 大需求）：复用 extractdir 流式提取 + 模型并发整理 + 有序入库；
  //   进度可看 / 可中止 / 可续跑。重启后把没跑完的任务标记为「暂停」，等用户点续跑（不自动猛跑）。
  const kbTaskStore = new KbTaskStore(roots.appDataRoot);
  const kbTaskManager = new KbTaskManager(kbTaskStore, modelStore, knowledgeStore, knowledgeVec, roots.appDataRoot);
  kbTaskManager.recoverOnBoot();
  // 「聊天记录整理→Word 原始档案（可下载 / 一键导入知识库）」长任务：spawn 引擎 chatlog（定位→取钥→解密→提取→整理→出 Word），
  //   成品 Word 落媒体目录、纯文本档案落任务目录供导入知识库；不可断点续跑（需现取密钥），重启即把没跑完的标记为「已中断」。
  const chatlogStore = new ChatlogTaskStore(roots.appDataRoot);
  const chatlogManager = new ChatlogTaskManager(chatlogStore, mediaStore, knowledgeStore, knowledgeVec, roots.appDataRoot, modelStore);
  chatlogManager.recoverOnBoot();
  // 「微信资料整理（不靠密钥·归集硬盘明文资料→抽 markdown）」长任务（用户 2026-06-19 拍板替掉旧聊天记录整理）：spawn 引擎 materials 子命令，
  //   归集（只读源·只拷出·分类去重·敏感不收·.dat 单独计数）→ 抽 markdown，产出落用户自选位置「<dest>/微信资料整理」、不进媒体目录；归集去重·重跑不翻倍。
  const materialsStore = new MaterialsTaskStore(roots.appDataRoot);
  const materialsManager = new MaterialsTaskManager(materialsStore, modelStore);
  materialsManager.recoverOnBoot();
  // 视频创作台·长任务后台化（第四期 4.3）：图文成片后台任务——发起即回 id、引擎后台真跑、进度落盘、关页/刷新不丢；
  //   重启后恢复时把「还在跑」的如实标成被打断（绝不假装还在跑）。
  const studioJobsStore = new StudioJobsStore(roots.appDataRoot);
  const studioJobsManager = new StudioJobsManager(studioJobsStore, modelStore, mediaStore);
  // 「整理成知识库 Word」长任务（用户 2026-06-19 第二问「整理成知识库的设置」搬进面板）：spawn 引擎 knowledge-base 子命令，
  //   从已归集的「微信资料整理」文件夹分章扩写成销售/产品/服务/品牌…知识库 Word（按目标字数撑十万字·没料不编造空书），成品落媒体目录供下载、确认后可一键导入知识库。
  const kbCompileStore = new KbCompileTaskStore(roots.appDataRoot);
  const kbCompileManager = new KbCompileTaskManager(kbCompileStore, mediaStore, modelStore, knowledgeStore, knowledgeVec, roots.appDataRoot);
  kbCompileManager.recoverOnBoot();
  // 后台长任务的名单只有这一份：账号改名问「这个人名下有没有在跑的」，/api/health 报「有没有在跑的」。新增一种就加在这里。
  // 没有任务管理器的（创作台导出、工作组回复、数据恢复等）在做的地方用 enterBackground 登记。
  const backgroundTasks = [
    ['文件夹整理成知识库', kbTaskManager],
    ['整理成知识库', kbCompileManager],
    ['微信资料整理', materialsManager],
    ['聊天记录整理', chatlogManager],
    ['视频成片', studioJobsManager],
  ] as const;
  probes.backgroundCount = () => backgroundTasks.reduce((n, [, manager]) => n + manager.runningCount(), backgroundWorkCount());
  // 「上传文件夹暂存区」（云端 / 公开模式专用）：通过域名访问的用户不在服务器本机、没有系统选择框，要整理**自己电脑**里的资料，
  //   只能把本地文件夹先上传到这个暂存区（拿到不透明 stagingId），再交给现成的「整理成知识库」流水线跑。本地桌面模式用不到（那边直接选本机文件夹）。
  const uploadStaging = new UploadStagingStore(roots.appDataRoot);
  // AI 大数据·精准线索 store 提前到 chat 路由前创建：对话「找企业老板/KP电话」工具要用它的凭据（注入引擎 payload）。
  const bigDataStore = new BigDataStore(roots.appDataRoot, vault);
  // 工具/插件纳管（用户 2026-07-04·#437）：按角色「关掉哪些能力单元」的减法名单存储。先于各网关/对话路由/定时调度器创建，
  //   供三处 spawn（网页对话 / 外部通道 / 定时任务）统一按本角色下发 disabled_tools——你在插件页把某工具关掉，处处都关掉。
  const toolSettingsStore = new ToolSettingsStore(roots.appDataRoot);
  const wechatGateway = new WechatGateway(channelsStore, modelStore, channelMessagesStore, mediaStore, memoryStore, personaStore, knowledgeStore, jobsStore, pendingDelivery, skillsStore, mcpStore, knowledgeVec, conversationStore, gatewayAccess, toolSettingsStore, kbTaskManager, bigDataStore, usageStore); // 末位 knowledgeVec（P0·知识一）：个人微信知识装配与网页端对齐（向量优先·回退关键词）；再末位 conversations（06 篇 §四·待办已并入 jobsStore 手动任务）；再末位 gatewayAccess（06 篇 §五·访问闸）
  // —— ★T101 MCP stdio 高危门接线（云端多客户隔离）——
  //   ① gateResolver：把「工作区键」反解成所属账号的 role/terminal —— 通道/后台路径（gateway-reply）没有请求态 auth，
  //      靠它才能既挡住云端普通客户、又不误伤本地主人（主人＝管理员，自定义启动命令的 MCP 在通道里照常可用）。
  //   ② 存量扫描：只统计并标记「已启用但当前配置未获精确审批」的 stdio 条目，绝不改 enabled、绝不删条目、绝不动 env；
  //      比上次多出来才报一条给管理员（T143 已改走告警总线：择优触达、24h 不重复、恢复即消失）。
  mcpStore.setGateResolver((workspaceKey: string): { role?: 'admin' | 'user'; permissions?: { terminal?: boolean } } | undefined => {
    try {
      // 默认角色的工作区键＝用户名；r:<id> 角色键要按账号的全部工作区键反查（与 personas.allWorkspaceKeys 同一把尺）。
      let acc = auth.accounts.findByUsername(workspaceKey);
      if (!acc) acc = auth.accounts.list().find((u) => personaStore.allWorkspaceKeys(u.username).includes(workspaceKey));
      if (!acc) return undefined; // store 在公开模式据此拒绝 stdio；本机无公开身份的旧场景保持兼容
      return { role: acc.role, permissions: { terminal: acc.role === 'admin' || !!acc.permissions?.terminal } };
    } catch {
      return undefined;
    }
  });
  try {
    const scan = mcpStore.scanPendingAdmin();
    if (scan.pending > 0) {
      log.warn(`MCP：${scan.pending} 个已启用的本地进程（stdio）服务尚未获得当前配置的管理员审批，条目原样保留，可在 MCP 面板逐项批准`);
      // T143：改走告警总线（这时网关还没建、sink 未接——总线会先落台账，setAlertSink 时把没触达过的补推一遍）。
      alerts.raise('mcp:pending-admin', 'warn',
        `⚠️ 有 ${scan.pending} 个 MCP 服务待管理员启用
这些本地进程配置尚未获得管理员逐项批准，已暂停连接（配置一字未动）。请到「MCP」面板的待审批清单逐项核对批准；修改命令、参数或环境后须重新审批。`,
        { fp: String(scan.pending) });
    } else {
      alerts.clear('mcp:pending-admin'); // 都启用了 → 告警自动消失
    }
  } catch (e) {
    log.warn('MCP 存量扫描出错（不影响启动）：' + (e as Error).message);
  }
  // 钉钉官方网关（官方 Stream 长连接收发；零依赖裸实现，与个人微信网关共用引擎回复核心 gateway-reply）。
  const dingtalkGateway = new DingtalkGateway(channelsStore, {
    modelStore,
    memory: memoryStore,
    media: mediaStore, // 模块E·品牌风格（用户 2026-07-04）：钉钉出海报/出稿也自动放本角色 LOGO（resolveBrandStyle 需 media 反解 LOGO→base64，与网页端一致）
    knowledge: knowledgeStore,
    vectorIndex: knowledgeVec, // P0·知识一：外部通道知识装配对齐网页端（向量优先·回退关键词·并入本人订阅共享库）
    personas: personaStore,
    messages: channelMessagesStore,
    jobs: jobsStore,
    skills: skillsStore,
    mcp: mcpStore,
    conversations: conversationStore, // 06 篇 §四「会话检索」：外部通道也在用户"回忆过去"时自动召回相关旧对话（与网页端一致；待办已并入 jobsStore 手动任务、经 jobs.renderTodoBlock 注入）
    toolSettings: toolSettingsStore, // 工具/插件纳管（#437）：本通道引擎回复也套用本角色的工具减法名单（与网页/定时同口径）
    kbTasks: kbTaskManager, // ★知识库整理（第十八轮）：AI 从通道启动「文件夹整理→知识库」后台长任务（与主对话同语义）
    bigData: bigDataStore, // ★大数据统计/缓存（第十八轮）：AI 大数据工具调用记统计+写缓存
    usage: usageStore, // ★用量记账（第二十轮）：通道回复也进用量统计（与主对话同语义）
    pending: pendingDelivery, // ★T141：用户在通道里说「补发/发我原文」→ 从归档直接取原文回推（不进模型·四通道同一处）
  }, mediaStore, pendingDelivery, gatewayAccess); // 产物落 media；pendingDelivery：定时任务产出"排队+下次说话补发"（企微/钉钉不支持到点主动推）；gatewayAccess：06 篇 §五 访问闸
  // 企业微信官方网关（智能机器人长连接 openws；零依赖裸实现，共用 gateway-reply 引擎核心）。
  const wecomGateway = new WecomGateway(
    channelsStore,
    {
      modelStore,
      memory: memoryStore,
      media: mediaStore, // 模块E·品牌风格（用户 2026-07-04）：企微出海报/出稿也自动放本角色 LOGO（resolveBrandStyle 需 media 反解 LOGO→base64，与网页端一致）
      knowledge: knowledgeStore,
      vectorIndex: knowledgeVec, // P0·知识一：外部通道知识装配对齐网页端（向量优先·回退关键词·并入本人订阅共享库）
      personas: personaStore,
      messages: channelMessagesStore,
      jobs: jobsStore,
      skills: skillsStore,
      mcp: mcpStore,
      conversations: conversationStore, // 06 篇 §四「会话检索」：外部通道也在用户"回忆过去"时自动召回相关旧对话（与网页端一致；待办已并入 jobsStore 手动任务、经 jobs.renderTodoBlock 注入）
      toolSettings: toolSettingsStore, // 工具/插件纳管（#437）：本通道引擎回复也套用本角色的工具减法名单（与网页/定时同口径）
    kbTasks: kbTaskManager, // ★知识库整理（第十八轮）：AI 从通道启动「文件夹整理→知识库」后台长任务（与主对话同语义）
    bigData: bigDataStore, // ★大数据统计/缓存（第十八轮）：AI 大数据工具调用记统计+写缓存
    usage: usageStore, // ★用量记账（第二十轮）：通道回复也进用量统计（与主对话同语义）
    pending: pendingDelivery, // ★T141：用户在通道里说「补发/发我原文」→ 从归档直接取原文回推（不进模型·四通道同一处）
    },
    mediaStore, // 产物(图片/文件)落 media → 网页「外部通道记录」展示（与个人微信一致）
    pendingDelivery, // 定时任务产出"排队+下次说话补发"（企微不支持到点主动推）
    gatewayAccess, // 06 篇 §五 访问闸（默认全放行·零回归）
  );
  // 飞书官方网关（飞书开放平台长连接事件订阅，依官方 Node SDK 懒加载接入；共用 gateway-reply 引擎核心 + 产物双端交付）。
  const feishuGateway = new FeishuGateway(
    channelsStore,
    {
      modelStore,
      memory: memoryStore,
      media: mediaStore, // 模块E·品牌风格（用户 2026-07-04）：飞书出海报/出稿也自动放本角色 LOGO（resolveBrandStyle 需 media 反解 LOGO→base64，与网页端一致）
      knowledge: knowledgeStore,
      vectorIndex: knowledgeVec, // P0·知识一：外部通道知识装配对齐网页端（向量优先·回退关键词·并入本人订阅共享库）
      personas: personaStore,
      messages: channelMessagesStore,
      jobs: jobsStore,
      skills: skillsStore,
      mcp: mcpStore,
      conversations: conversationStore, // 06 篇 §四「会话检索」：外部通道也在用户"回忆过去"时自动召回相关旧对话（与网页端一致；待办已并入 jobsStore 手动任务、经 jobs.renderTodoBlock 注入）
      toolSettings: toolSettingsStore, // 工具/插件纳管（#437）：本通道引擎回复也套用本角色的工具减法名单（与网页/定时同口径）
    kbTasks: kbTaskManager, // ★知识库整理（第十八轮）：AI 从通道启动「文件夹整理→知识库」后台长任务（与主对话同语义）
    bigData: bigDataStore, // ★大数据统计/缓存（第十八轮）：AI 大数据工具调用记统计+写缓存
    usage: usageStore, // ★用量记账（第二十轮）：通道回复也进用量统计（与主对话同语义）
    pending: pendingDelivery, // ★T141：用户在通道里说「补发/发我原文」→ 从归档直接取原文回推（不进模型·四通道同一处）
    },
    mediaStore,
    gatewayAccess, // 06 篇 §五 访问闸（默认全放行·零回归；飞书发信人身份取 open_id）
    pendingDelivery, // ★补发队列（2026-08-31·对齐企微/钉钉/个人微信）：主动推失败时排队，用户下次说话由网关补发（必达）
  );
  // ★T143 告警总线接线（四个网关都建好之后）：告警**择优触达**——首选→次选→个人微信尽力→全不可达才排队补发。
  //   通道顺序＝数据根 alerts-config.json 的 preferred（'飞书' / '企业微信' / 缺省 'auto'＝飞书→企微→个人微信）。
  //   ⚠️ 这里给的 push 是**纯推送**（绝不自带排队）：排队只在总线判定「全通道不可达」时对首选通道做一次，
  //      否则「次选推成功 + 首选队列里还压着一份」＝用户收两遍。
  const alertPreferred = ((): string => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(roots.appDataRoot, 'alerts-config.json'), 'utf8')) as { preferred?: string };
      return (j.preferred || 'auto').trim() || 'auto';
    } catch {
      return 'auto'; // 没配就按 飞书→企微→个人微信（用户定了首选通道，改这个文件里一个字符串即可）
    }
  })();
  const alertChans = [
    { name: '飞书', platform: 'feishu', push: (u: string, t: string) => feishuGateway.pushScheduledText(u, t) },
    { name: '企业微信', platform: 'wecom', push: (u: string, t: string) => wecomGateway.pushScheduled(u, t) },
    { name: '个人微信', platform: 'wechat', push: (u: string, t: string) => wechatGateway.pushScheduledText(u, t) },
  ];
  setAlertSink({
    channels: alertPreferred === 'auto'
      ? alertChans
      : [...alertChans.filter((c) => c.name === alertPreferred), ...alertChans.filter((c) => c.name !== alertPreferred)],
    // 全通道不可达才排队；kind='notify'＝按通知档 TTL（7 天内说话都还补发得到）。
    queue: (u, platform, text, dedupKey) => pendingDelivery.enqueue(u, platform, { text, name: '系统告警', kind: 'notify', dedupKey }),
    // 网页收件箱这一路**每次真触达都走**：它不受 IM 推送窗口限制，是最可靠的一路，绝不当备胎。
    inbox: (ws, issue) => scheduledInbox.enqueue(ws, {
      convId: '', title: '系统告警', isNew: false, content: issue.text,
      at: issue.at, jobId: issue.key, jobName: '系统告警', kind: 'alert',
    }),
    admin: () => auth.accounts.list().find((u) => u.role === 'admin' && !u.disabled)?.username,
  });
  // 监督器留下的崩溃事件（logs/alerts-queue.ndjson）：**必须在 setAlertSink 之后**消费，否则推不出去。
  try {
    const n = consumeQueueFile(path.join(roots.appDataRoot, 'logs'));
    if (n) log.info(`已上报 ${n} 条监督器留下的告警（后端崩过并被自动重启）`);
  } catch {
    /* 消费告警队列失败绝不影响启动 */
  }
  // 定时任务调度器（网关创建后再建）：执行器据任务「产出去向」把结果投递回触发通道——
  //   个人微信现已接入（受微信"主动推送窗口"限制，超窗则如实记摘要、结果仍存面板）；企微/飞书/钉钉待接入。
  const channelDeliver = async (
    output: string,
    username: string,
    text: string,
    products?: ChannelProducts,
    profileDir?: string,
    /** ★T141：排队件来历（定时任务 kind='brief'、RPA 通知 kind='notify'、只有产物没正文的 kind='file'）——
     *  决定队列 TTL 档与同名折叠判据，并让归档件能写回来源任务的运行记录。缺省＝brief，与旧件同档。 */
    meta?: PendingDeliverMeta,
  ): Promise<{ ok: boolean; error?: string }> => {
    // 各通道（微信/企微/飞书/钉钉）都按纯文本展示、不渲染 Markdown——统一转纯文本，
    //   否则定时产出（如早报的 `# 标题`/`**加粗**）会带着原始记号发过去（与各通道即时回复一致）。
    // 排队件来历归一（五处 enqueue 同一把尺）：缺省 brief 档；只有产物没正文的分支各自强制 'file'。
    const pmeta = { kind: meta?.kind || 'brief', jobId: meta?.jobId, name: meta?.jobName } as const;
    const plain = markdownToPlain(text) || text;
    // 只有产物没文字（如一张海报没配文）也照发：补一句「已为你生成 N 项产出，请查收。」当正文——
    //   既让用户知道有东西来了，也给微信一句话去探"主动推送窗口"是否还开着（有话才发得出去/才知开没开）。
    const nProd = channelProductCount(products);
    const caption = plain.trim() ? plain : (nProd ? `已为你生成 ${nProd} 项产出，请查收。` : plain);
    // 企微/钉钉排队 & 微信超窗补发：产物字节绝不塞进 pending JSON（几 MB b64 会撑爆、拖慢每次 IO）——
    //   先把每份产物存进本用户媒体库拿到同源小 URL，只把 URL 引用排进队列；补发时反解回字节再上传（refsToChannelProducts）。
    //   T147 收口：这段实现搬去 channels/gateway-common.productsToQueueRefs（企微断线兜底也要用同一段·同一逻辑只留一处）。
    const productsToQueueRefs = (): PendingProductRef[] => gwProductsToQueueRefs(mediaStore, profileDir, products);
    if (output === '个人微信') {
      // 微信可到点主动推（受"防打扰窗口"限制）：文本 + 产物（海报/文档/音视频…）一起真发；超窗则把文本+产物引用排队，下次说话必达。
      const r = await wechatGateway.pushScheduledProducts(username, caption, products);
      if (!r.ok) {
        pendingDelivery.enqueue(username, 'wechat', { text: caption, files: productsToQueueRefs(), name: pmeta.name, kind: pmeta.kind, jobId: pmeta.jobId });
        return { ok: false, error: '微信主动推送窗口暂关，已排队——你下次在微信跟机器人说句话即自动补发；结果也在「定时任务」面板。' };
      }
      return r;
    }
    if (output === '飞书') {
      // 飞书可随时主动推（无微信那种窗口限制），最适合每日早报这类定时投递：文本 + 产物一起真发。
      // ★失败兜底（2026-08-31·对齐企微/钉钉/个人微信）：推送未成（还没会话/网关未连/上传失败）→ 文本+产物引用排队，
      //   用户下次在飞书说话由网关补发（必达·绝不丢产出·绝不假装已推）。
      const r = await feishuGateway.pushScheduledProducts(username, caption, products);
      if (!r.ok) {
        pendingDelivery.enqueue(username, 'feishu', { text: caption, files: productsToQueueRefs(), name: pmeta.name, kind: pmeta.kind, jobId: pmeta.jobId });
        return { ok: false, error: `飞书主动推送未成（${r.error || '失败'}）；已排队——下次你在飞书里跟机器人说句话即自动补发；结果也在「定时任务」面板。` };
      }
      return r;
    }
    if (output === '企业微信') {
      // ★企微主动推送（2026-08-29·官方 101463 aibot_send_msg）：用户跟机器人说过话即可到点直推 markdown 文本——
      //   早报/定时产出不再等用户下次开口。仅文本可推：产物（图片/文件）与推送失败/无会话情形 → 照旧排队，
      //   用户下次说话由网关补发（必达·绝不丢产出·绝不假装已推）。
      const refs = productsToQueueRefs();
      const push = await wecomGateway.pushScheduled(username, caption);
      if (push.ok) {
        if (refs.length) {
          pendingDelivery.enqueue(username, 'wecom', { files: refs, name: pmeta.name, kind: 'file', jobId: pmeta.jobId }); // 只有产物没正文＝file 档（放得久一些）
          return { ok: false, error: '文字已推送到企业微信；企微官方接口（aibot_send_msg）只能主动推文字/卡片，图片和文件没法主动推——已为你排队，下次在企微里说句话即自动补发。' };
        }
        return push;
      }
      pendingDelivery.enqueue(username, 'wecom', { text: caption, files: refs, name: pmeta.name, kind: pmeta.kind, jobId: pmeta.jobId });
      return { ok: false, error: `企微主动推送未成（${push.error || '失败'}）；已排队——下次你在企微里跟机器人说句话即自动补发；结果也在「定时任务」面板。` };
    }
    if (output === '钉钉') {
      pendingDelivery.enqueue(username, 'dingtalk', { text: caption, files: productsToQueueRefs(), name: pmeta.name, kind: pmeta.kind, jobId: pmeta.jobId });
      return { ok: false, error: '钉钉不支持到点主动推；已为你排队——下次你在钉钉里跟机器人说句话即自动补发；结果也在「定时任务」面板。' };
    }
    return { ok: false, error: `${output} 的定时投递还在接入中（结果已存「定时任务」面板，可在那里查看）` };
  };
  // 后台 3D 任务台账（用户 2026-07-10「耗时较长的 3D 任务→后台好了自动发回窗口」）：网页对话里 AI 建的后台 3D 异步任务落这里
  //   （只存任务 id 等元数据·绝不含密钥），由下方扫描器隔间隔轮询、好了自动把模型投回发起的那条对话。后端重启可从台账恢复继续轮询。
  const mediaTaskStore = new MediaTaskStore(roots.appDataRoot);
  // 实时旁观镜像（用户 2026-07-05「让普通用户实时看到 AI 干活过程·定时任务也一样」）：作业管理器**提升到此一处创建**——
  //   网页对话路由与定时任务执行器共用**同一个**。定时任务到点在后台跑引擎时把过程"直播"进来、用户自己的网页端订阅旁观；
  //   若各建一个，执行器广播的镜像网页端根本看不到。构造参数与 routes.ts 内原有那次逐一对齐（同一逻辑只留一处·免漂移）。
  //   末位 mediaTaskStore：网页对话里 AI 建后台 3D 任务（pending3d 事件）时据用户上下文落台账（仅此一路开启·外部通道/定时任务不登记）。
  const activeProfile = (user: string, profile: string): boolean => {
    const account = auth.accounts.findByUsername(user);
    return !!account && account.profileDir === profile && auth.isUsable(account);
  };
  const chatJobManager = new ChatJobManager(memoryStore, usageStore, mediaStore, outputStore, wechatGateway, bigDataStore, jobsStore, skillsStore, mcpStore, knowledgeStore, knowledgeVec, kbTaskManager, mediaTaskStore, conversationStore, modelStore, lessonStore, activeProfile); // conversationStore（T115）：作业收尾把本轮助手回复权威落库，关页/断网也不丢结果；末位 modelStore：AI 部署本地模型后在作业里就地登记（页面关了也登记）
  // 2026-10-21：启动时如果盘上恢复出「被打断」的作业，走 T143 告警总线说一声——
  //   否则用户只会看到「对话里半截回复」，不知道上次是崩了、更不知道点开可以接着做。
  try {
    const rr = chatJobManager.restoreReport;
    if (rr && rr.interrupted > 0) {
      alerts.raise('crash:unfinished-tasks', 'warn',
        `上次运行有 ${rr.interrupted} 条任务被打断（可能没做完）。打开对应对话即可看到中断说明，发一句「继续」或点计划卡就能接着做。`,
        { fp: String(rr.interrupted) });
    } else {
      alerts.clear('crash:unfinished-tasks');
    }
  } catch { /* 告警绝不影响启动 */ }

  // T94：关停判据的作业面探针——「现在有多少活在跑」＝网页对话在飞作业（这里灌）+ 四类在途重活（各链自登记）。
  registerJobsProbe(() => chatJobManager.ownActiveCount());
  const awake = createTaskAwakeGuard(resolveEnginePython);
  probes.taskAwake = awake.state;
  coreScope.track(awake.close);
  if (awake.state() === 'idle') {
    coreScope.scopedInterval(() => awake.sample(activeWorkCount() > 0 || probes.backgroundCount() > 0), 3000).unref();
  }
  // 后台 3D 任务扫描器：每 20s 把台账里在飞任务逐个轮询（spawn 引擎 media-poll），好了下载产物落盘成下载卡片、自动投回发起对话
  //   （写会话库权威副本 + 塞实时收件箱当场弹）；失败/过期如实告知；网络抖动保留下跳再试。查询时只用提交任务的服务商，按工作区实时核对授权并读取密钥。
  const mediaTaskScanner = new MediaTaskScanner({
    store: mediaTaskStore,
    media: mediaStore,
    conversations: conversationStore,
    inbox: scheduledInbox,
    resolveThreed: (wk, task) => resolveTaskOrigin(modelStore, wk, task),
  });
  mediaTaskScanner.start();
  // 执行器注入：外部通道投递器 + 应用内对话回投（会话库/媒体/图恢复记录/实时收件箱）——产出去向＝当前/新建对话窗口时结果直达对话。
  const jobScheduler = new JobScheduler(
    jobsStore,
    createJobExecutor(modelStore, memoryStore, {
      accounts: auth.accounts,
      deliver: channelDeliver,
      conversations: conversationStore,
      media: mediaStore,
      outputs: outputStore,
      inbox: scheduledInbox,
      toolSettings: toolSettingsStore, // 工具/插件纳管（#437）：定时任务到点也套用本角色的工具减法名单（与网页/通道同口径）
      personas: personaStore, // 角色人设：定时任务到点按本角色选中的人设注入 system，「和对话窗口一样」用该角色口吻作答（纯提示上下文·不引入能力）
      skills: skillsStore, // 本角色已启用技能：到点按任务文本自动召回该角色技能注入 skills（与网页/通道同口径·纯提示上下文·不引入能力）
      chatJobs: chatJobManager, // 实时旁观镜像：仅「回投已存在的发起对话」时注册瞬态镜像作业，把过程直播给用户自己的网页端（缺省不注册·零回归）
      knowledge: knowledgeStore, // 知识库（RAG）：定时任务到点按本角色知识库、以任务指令作检索注入命中资料，「和对话窗口一样」（与网页/官方网关共用同一条 pickKnowledgeForChat）
      vectorIndex: knowledgeVec, // 知识库向量检索（本地固定嵌入）：与 knowledge 配套向量优先命中；未就绪→自动回落关键词检索（零回归）
      usage: usageStore, // T131 用量记账：定时任务到点跑引擎也进台账（每轮含重试轮各一条·反查拥有者记到账号名下）
    }),
    // RWR-D06：持久调度尝试（租约+崩溃恢复矩阵）——用户 2026-08-15 文档 D06 卡
    new ExecutionAttemptStore(roots.appDataRoot),
    // ★T142 过期回投：cron 迟到超阈值这一跳不补跑时，把「本应几点、过去多久、下一跳会照跑、也可手点立即运行」
    //   如实告诉用户——**绝不静默过去**。刻意复用 deliverJobFailure：那条已经把「只投应用内对话 + 收件箱、
    //   刻意不发外部通道、任何异常吞成注脚」的产品决定钉死了，同一逻辑只留一处。
    async (wk, job, text) => {
      await deliverJobFailure(resolveJobOutputRouting(job, wk, true), job, text, {
        conversations: conversationStore,
        inbox: scheduledInbox,
      });
    },
    {
      // 后台最多使用四路，尽量为交互请求保留一个引擎名额。
      maxConcurrent: sharedEngineGate().maxConcurrency - 1,
      ownerOf: workspace => usernameForWorkspaceKey(workspace, { personas: personaStore }),
    },
  );
  jobScheduler.start();
  // 运行作用域登记（7.1）：调度器/媒体扫描器的停止句柄登记进核心作用域——关停排空时统一调用
  // （原先进程退出靠 unref 不等它们，现在优雅关停路径会先真停跳、再收连接）。
  // T94：会话库冲刷**最先登记**＝逆序排空时**最后执行**（调度器/扫描器都停跳后再落最终一版，绝不丢最后一笔）。
  conversationStore.registerFlush(coreScope);
  coreScope.track(() => jobScheduler.stop());
  coreScope.track(() => mediaTaskScanner.stop());
  app.use(
    '/api/chat',
    restoreGate, // ★T110：一键恢复落位那几秒里，写请求 409 请其稍后再试（读照常）——绝不让新写的内容被恢复包盖掉
    createChatRouter(
      modelStore,
      memoryStore,
      usageStore,
      mediaStore,
      outputStore,
      conversationStore,
      personaStore,
      wechatGateway,
      knowledgeStore,
      bigDataStore,
      knowledgeVec,
      jobsStore,
      skillsStore,
      mcpStore,
      kbTaskManager,
      scheduledInbox,
      toolSettingsStore, // 工具/插件纳管（#437）：网页对话按本角色的工具减法名单下发 disabled_tools
      chatJobManager, // 实时旁观镜像：与上面定时任务执行器**共用同一个**作业管理器（一处创建·两边共享），定时任务的实时过程才能被网页端订阅到
      auth.accounts, // 在册账号库：用户分析总览名单以在册账号为准（已删用户的数据残留不冒充在册用户）
      customerStore, // 客户档案（T81）：用户分析行带客户名
    ),
  );

  // —— 多用户后台（仅管理员）：新建/编辑/停用/删除同事账号，配权限 + 模型白名单 ——
  //   #6e 建用户即按勾选配备内置角色：出厂播种器在下方 ~500 行才建，故用后绑 hook 兜住（与 seedAccountHook 同款延迟绑定）。
  let seedRolesHook: ((username: string, roleIds?: string[]) => void) | undefined;
  // #6d 恢复出厂配置同样后绑（出厂播种器在下方 ~500 行才建）：把已安装角色的知识库/记忆/技能刷回出厂种子。
  let restoreRolesHook: ((username: string, roleIds?: string[]) => RestoreSummary | undefined) | undefined;
  // ★T106：停用/删除账号连它名下的对外接口密钥一起停；这里复用鉴权链前创建的同一 apiServiceStore。
  // 账号改名后立刻让四家通道网关按新键对账（闭包在下方通道小节才建，这里后绑；没绑上就等 30s 例行对账，不算失败）。
  let renameGatewayResync: (() => void) | undefined;
  app.use(
    '/api/users',
    lazyRouter(async () => (await import('../users/routes.js')).createUsersRouter(
      auth.accounts,
      (u, roleIds) => seedRolesHook?.(u, roleIds),
      (u, roleIds) => restoreRolesHook?.(u, roleIds),
      // #438 批量授权：插件（工具）开关写到目标用户的每个角色工作区（toolSettingsStore + personaStore.allWorkspaceKeys）。
      toolSettingsStore,
      (u) => personaStore.allWorkspaceKeys(u),
      // ★T106 级联吊销：停用/设为已过期/删除账号 → 该用户全部会话清空 + 名下对外接口密钥全部停用（真吊销，不是只灰按钮）。
      (u) => auth.tokens.revokeAllOf(u),
      (u) => apiServiceStore.disableAllOf(u),
      // ★security-14：登录锁接进用户管理——列表带「已锁定」态、行内可解锁（原先锁了只能干等 15 分钟）。
      auth.lock,
      // 账号改名（2026-09-21）：数据根 + 三个钩子。改名前：TA 有对话在跑就拒；搬数据前一刻冲刷并清空对话库缓存
      //   （它是内存先行、落盘防抖的，不冲刷会把 ≤2s 的改动丢在旧名下、不清缓存会按旧键再写回旧目录）；
      //   改完：刷全部持内存态的库（知识库/对话库/向量/影子事实层…）+ 按新工作区键热重载 + 四家通道网关立刻按新键对账。
      //   记忆/技能/人设/用量这几家按 mtime+size 自愈（改名用原子写、盘上文件一定换了）。
      {
        appDataRoot: roots.appDataRoot,
        rpaRoot: rpaDataRoot(),
        // 后台长任务也算在跑（2026-12-23 修）：原先只问对话，整理到一半改了名，进度和完成状态就再也写不进新名下
        busyReason: (u) => (chatJobManager.hasActiveJobsOf(u) ? '还有对话在进行中' : runningTasksReason(u, [...backgroundTasks, ['定时任务', jobScheduler]])),
        beforeRename: () => {
          conversationStore.flushNow();
          conversationStore.invalidate();
        },
        afterRename: async (from, to) => {
          await knowledgeVec.stopBuilding(from); // 正在建的还按旧名字存，会又写出一份旧名下的索引
          const r = await invalidateAllStores(`账号改名 ${from} → ${to}`);
          const failed = r.failed.map((f) => `${f.name}（${f.error}）`);
          try {
            await hotReloadWorkspaces([to]);
          } catch (e) {
            failed.push(`按新工作区键热重载：${(e as Error).message}`);
          }
          try {
            renameGatewayResync?.();
          } catch (e) {
            failed.push(`通道网关对账：${(e as Error).message}`);
          }
          return failed;
        },
      },
    )),
  );

  // —— 模块F·管理员免密代登（仅管理员）：进入/退出代登某普通用户身份；切身份只发生在 attachAuth 唯一注入点 ——
  //    2026-08-15 起 createAdminRouter 还带「一键备份全部数据」（GET /api/admin/backup 流式 zip 整个数据根，仅管理员）。
  app.use('/api/admin', lazyRouter(async () => (await import('../admin/routes.js')).createAdminRouter(auth, roots.appDataRoot)));
  // 检查公开发布页。定时任务仅在管理员主动开启后联网，手动检查不受影响。
  const updateChecker = new UpdateChecker(roots.appDataRoot, { localBuild: () => localBuild });
  app.use('/api/system/update', lazyRouter(async () => (await import('../admin/update-routes.js')).createUpdateRouter(updateChecker)));
  const updateFirst = setTimeout(() => { void updateChecker.patrol().catch(() => undefined); }, 3 * 60_000);
  updateFirst.unref?.();
  const updateTimer = coreScope.scopedInterval(() => { void updateChecker.patrol().catch(() => undefined); }, 24 * 3600_000);
  updateTimer.unref?.();

  // —— 长期记忆管理（范式六 透明可干预）：用户查看/增改删/清空 AI 记住的关于自己的事实与偏好 ——
  //    模块E：传入 mediaStore，供「品牌风格·上传 LOGO」把文件落本人媒体目录（只把同源引用存进品牌风格）；
  //    传入 modelStore，供「AI 看 LOGO 自动生成品牌风格」按当前角色解析模型回退链（PRD §4.3）。
  app.use('/api/memory', restoreGate, lazyRouter(async () => (await import('../memory/routes.js')).createMemoryRouter(memoryStore, mediaStore, modelStore, (ws) => consolidateMemory(ws)))); // 末位：记忆整并（2026-09-21）

  // —— 定时任务管理（05 篇模块 8 / 权限 jobs）：建/改/删/暂停恢复 + 运行历史 + 立即运行一次；到点触发由调度器执行 ——
  app.use('/api/jobs', lazyRouter(async () => (await import('../jobs/routes.js')).createJobsRouter(jobsStore, jobScheduler, pendingDelivery))); // 末位 pendingDelivery：T141 待补发队列/归档的面板视图（GET /pending、清除＝归档、重新补发）

  // —— 角色/人设管理（05 篇模块 4 / 权限 profiles）：增删改查 + 选中；选中角色作为 caller_system 注入对话 ——
  app.use('/api/personas', lazyRouter(async () => (await import('../personas/routes.js')).createPersonasRouter(personaStore)));

  // —— 技能管理（05 篇模块 6 / 权限 skills）：增删改查 + 启用/禁用 + FR7 知识订阅（订阅源清单/立即同步，注入 knowledgeStore）——
  // 技能成效账 + 自动发现（优化清单第 6 条·2026-09-21）：成效账读本工作区会话对 👍/👎；自动发现读用户说过的话、
  //   聚簇用本工作区当前嵌入源（没有就文字档）、草稿由该工作区自己的模型链写（同记忆整并那条 lane、60s 上限）。
  const discoverStore = new DiscoverStore(roots.appDataRoot);
  const discoverSkills = (workspaceKey: string) =>
    runDiscovery({
      samples: () => collectSamples(conversationStore.list(workspaceKey), new Set(skillsStore.listAudit(workspaceKey).filter((e) => e.convId && e.assistantAt).map((e) => `${e.convId}:${e.assistantAt}`))),
      existingTriggers: () => skillsStore.list(workspaceKey).skills.flatMap((s) => (s.triggers || '').split(/[,，\n]/).map((t) => t.trim()).filter(Boolean)),
      handled: new Set(discoverStore.get(workspaceKey).handled),
      embed: (() => {
        try {
          const src = skillsStore.resolveEmbedFor(workspaceKey);
          return src ? (texts: string[]) => src.embed(texts) : undefined;
        } catch {
          return undefined;
        }
      })(),
      ask: async (system, user) => {
        const providers = buildProviders(modelStore, modelKeyForRun(modelStore, workspaceKey, { personas: personaStore }));
        if (!providers.length) throw new Error('还没配置可用模型');
        const r = await runEngineChatText({ providers, messages: [{ role: 'user', content: `${system}\n\n${user}` }], plainText: true }, { timeoutMs: 60_000, lane: 'batch' });
        if (r.error) throw new Error(r.error);
        return r.text || '';
      },
    });
  app.use('/api/skills', restoreGate, lazyRouter(async () => (await import('../skills/routes.js')).createSkillsRouter(skillsStore, personaStore, auth.accounts, knowledgeStore, { listConversations: (ws) => conversationStore.list(ws), discover: discoverSkills, discoverStore, media: mediaStore }))); // media：技能附带文件落本人媒体目录（2026-09-21·带东西）
  // FR7 §十「知识联动」单点接线：知识库任一写入路径（面板增删改/导入、聊天落库、聊天记录·微信资料·知识库汇编落库）落盘后，
  // 自动刷新该工作区里「订阅了知识源」的技能知识层（带可追溯标注、有变化才留备份、幂等）。best-effort，绝不连累知识写入。
  knowledgeStore.onChange((workspaceKey) => refreshAllSubscribedSkills(skillsStore, knowledgeStore, workspaceKey));

  // —— 外部通道管理（05 篇模块 9 / 权限 channels）：接入微信/企业微信/飞书/钉钉/QQ/Telegram 等；凭据加密、对外只回指纹 ——
  //    （channelsStore / channelMessagesStore / wechatGateway 已在上方 chat 路由前创建，供"网页端→微信"复用同一网关。）
  // T131：与下面三家官方网关同口径，按「所有有通道记录的工作区键」对账——非默认角色（r:<id>）下扫码登录的
  //   微信通道，过去会在下一轮 syncAll 被当成「不再需要」掐掉（wanted 集合里只有账号名、没有它），
  //   真机表现就是「登录后不到一分钟就掉线」。
  //   ★不弱化证明：allKeys() ＝ Object.keys(channels 库 users)，任何有微信通道的账号键必在其中；
  //     没有通道记录的账号在旧写法里 store.list(u) 也是空、本就零贡献 —— 对「能被拉起的通道集合」是严格超集。
  const syncWechat = (): void => wechatGateway.syncAll(channelsStore.allKeys());
  // 钉钉按「所有有通道的工作区键」(含 r:<id> 角色，channelsStore.allKeys) 对账连接——非默认角色下接入的钉钉通道也能被拾起。
  const syncDingtalk = (): void => dingtalkGateway.syncAll(channelsStore.allKeys());
  const syncWecom = (): void => wecomGateway.syncAll(channelsStore.allKeys());
  const syncFeishu = (): void => feishuGateway.syncAll(channelsStore.allKeys());
  renameGatewayResync = () => {
    syncWechat();
    syncDingtalk();
    syncWecom();
    syncFeishu();
  };
  // 四个常驻网关的运行时（网关管理面板与下面的断线看守同用这一份）
  const gatewayRuntimes = { wechat: wechatGateway, wecom: wecomGateway, dingtalk: dingtalkGateway, feishu: feishuGateway };
  // 断线看守（2026-09-18·真机：本机代理软件把国内聊天工具的连接拦坏，个人微信一整夜收不到消息，系统一声没吭）：
  //   随下面的对账每 30 秒巡一遍——某通道连续 10 分钟连不上就经告警总线提醒一次（网页收件箱必达），连上即收回。只看不动连接。
  const gatewayOutageWatch = new GatewayOutageWatch({ store: channelsStore, runtimes: gatewayRuntimes, keys: () => channelsStore.allKeys() });
  setActiveOutageWatch(gatewayOutageWatch); // 「外部通道」页面据它叠上实时断线状态（通道记录里存的状态断网时不会变）
  // 服务就绪后扫描所有已连接通道开始收发；之后每 30s 重扫一次，兜底拾起新登录/新配置/停用变化。
  syncWechat();
  syncDingtalk();
  syncWecom();
  syncFeishu();
  const channelTimer = coreScope.scopedInterval(() => {
    syncWechat();
    syncDingtalk();
    syncWecom();
    syncFeishu();
    void gatewayOutageWatch.check();
  }, 30_000);
  channelTimer.unref?.();
  // —— 监督器心跳看护（T91）：每 30s 查一次 supervisor.lock；pid 不活或心跳 >60s → WARN 一次（不刷屏），
  //    恢复后允许再报。判定与 /api/health 同一处真源（readSupervisorLock + supervisorMissing）。
  let supWarned = false;
  const supervisorWatchTimer = coreScope.scopedInterval(() => {
    const s = readSupervisorLock(roots.appDataRoot);
    const missing = supervisorMissing(s);
    if (missing && !supWarned) {
      supWarned = true;
      log.warn(`监督器失联：锁 pid=${s.pid ?? '?'}${s.alive ? '' : '（进程已不在）'}${s.ageMs >= 0 ? `，心跳已 ${Math.round(s.ageMs / 1000)}s 未更新` : ''}——后端崩了将无人拉起，请在界面点「本机一键拉起」或重跑启动器。`);
    } else if (!missing && supWarned) {
      supWarned = false;
      log.info('监督器已恢复（锁心跳正常）。');
    }
  }, 30_000);
  supervisorWatchTimer.unref?.();
  // —— 开机自启提醒（2026-09-20 真机：凌晨关机、早上开机，OwlAgent 没自己回来，停了 8 小时没人知道）——
  //    每 5 分钟看一眼：桌面版 Windows + 看护计划任务确实没装 + 后端已起 10 分钟 → 往收件箱提醒一次
  //    （总线自带 24 小时去重）；装上了当场收回；查不成（null）一律不吭声，绝不拿「不知道」去打扰。
  const autostartNudgeTimer = coreScope.scopedInterval(() => {
    void autostartTaskState().then((taskRegistered) => {
      checkAutostartNudge({
        platform: process.platform,
        publicMode: auth.publicMode,
        taskRegistered,
        uptimeMs: process.uptime() * 1000, // 本进程起来多久（不用另存一个时刻）
      });
    }).catch(() => { /* 探针出岔：这一轮不提醒，下一轮再说 */ });
  }, 5 * 60_000);
  autostartNudgeTimer.unref?.();
  // —— 每日自动备份看护（T96）：每 60s 判「到时且今日未跑」；备份本体在工作线程里跑，绝不占主线程。
  //    提醒走与「MCP 待启用」同一条路（微信主动推 + 设置页红徽章双保险）：推不出去只记日志，绝不吞、也绝不影响备份本身。
  setBackupNotifier((text) => {
    const adm = auth.accounts.list().find((u) => u.role === 'admin' && !u.disabled);
    if (!adm) return;
    void wechatGateway
      .pushScheduledText(adm.username, text)
      .then((r) => {
        if (!r.ok) log.warn('自动备份提醒未送达：' + (r.error || '未知原因') + '——设置页的徽章仍在，不影响看见');
      })
      .catch(() => { /* 推送失败绝不影响备份本身 */ });
  });
  const backupTimer = coreScope.scopedInterval(() => {
    void tickBackup(roots.appDataRoot);
  }, 60_000);
  backupTimer.unref?.();
  app.use('/api/channels', lazyRouter(async () => (await import('../channels/routes.js')).createChannelsRouter(channelsStore, channelMessagesStore, wechatGateway, dingtalkGateway, wecomGateway, feishuGateway, mediaStore, gatewayAccess)));

  // —— 插件管理（05 篇模块 7 / 权限 plugins）：列出/安装/更新/卸载/启停；清单管理层，真实加载由引擎插件系统接入 ——
  //   2026-08-15 起带「系统能力插件」目录（模型/工具/技能/会话/沙箱/存储/循环/调度/UI 九大类，插件页全可见·用户目标）。
  const pluginsStore = new PluginsStore(roots.appDataRoot);
  const presetStore = new PresetStore(roots.appDataRoot); // 插件预设：按工作区存，跟着数据根走
  app.use('/api/prefs', lazyRouter(async () => (await import('../prefs/routes.js')).createPrefsRouter(new PanelPrefsStore(roots.appDataRoot)))); // 面板开关跟账号走（2026-10-18）
  app.use(
    '/api/plugins',
    lazyRouter(async () => (await import('../plugins/routes.js')).createPluginsRouter(pluginsStore, {
      modelStore,
      skillsStore,
      toolSettings: toolSettingsStore,
      presets: presetStore,
      channelsCount: (wk?: string) => {
        try {
          // 黑盒报告 BUG-24：原先合并**所有**工作区的通道计数——云端用户能看到全部署的通道总数（跨租户泄漏）。
          // 改为只数当前工作区自己的（本机单人=数字不变）。
          const all = wk ? channelsStore.list(wk).channels : [];
          return { total: all.length, enabled: all.filter((c) => c.enabled).length };
        } catch {
          return { total: 0, enabled: 0 };
        }
      },
    })),
  );

  // —— 工具/插件纳管（05 篇模块 7 / 权限 plugins·用户 2026-07-04·#437）：引擎全部内置工具在插件页展示、按角色开关、恢复出厂 ——
  //   只存/改「减法名单」（关掉哪些能力单元）；后端把关掉的单元摊平成 disabled_tools 随三处 spawn 下发（对话/通道/定时同口径），绝不放开任何被授权门关着的高危工具。
  app.use('/api/tools', lazyRouter(async () => (await import('../tools/routes.js')).createToolsRouter(toolSettingsStore)));

  // —— MCP 服务（Model Context Protocol，权限 plugins）：配置外部 MCP server（stdio/sse/http）为 AI 引入工具；env/headers 加密、对外只回键名；真实连接由引擎 MCP 客户端接入 ——
  app.use('/api/mcp', lazyRouter(async () => (await import('../mcp/routes.js')).createMcpRouter(mcpStore)));

  // —— RPA 插件（第十大类·用户 2026-08-16）：流程自动化——复用浏览器/桌面/调度/安全/事件，走插件权限 ——
  // deliver＝channelDeliver（2026-08-18 运行结果通知）：RPA 流程跑完的通知走定时任务外部通道**同一条**投递器（绝不另造一套）。
  app.use('/api/rpa', lazyRouter(async () => (await import('../rpa/routes.js')).createRpaRouter({ toolSettings: toolSettingsStore, modelStore, memory: memoryStore, media: mediaStore, bigData: bigDataStore, deliver: channelDeliver })));

  // —— 知识库（资料条目，权限 memory）：增删改查 + 启停 + 轻量检索；knowledgeStore 已在上方 chat 路由前创建（供对话 RAG 注入）——
  app.use('/api/knowledge', restoreGate, lazyRouter(async () => (await import('../knowledge/routes.js')).createKnowledgeRouter(knowledgeStore, knowledgeVec)));
  // —— 引擎干活中途查知识库（2026-09-21·优化清单第 1 条）：同机内部令牌 + 随负载下发的检索票双重校验，跑与轮前预取同一条管线 ——
  app.post('/api/engine-internal/renew-files', restoreGate, (req, res) => {
    if (!internalTokenOk(req)) { res.sendStatus(403); return; }
    const expires = renewFileLease(req.body?.job, req.body?.key, activeProfile);
    if (!expires) { res.sendStatus(403); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ expires_at: expires });
  });
  app.use('/api/knowledge-internal', restoreGate, lazyRouter(async () => (await import('../knowledge/internal-routes.js')).createKnowledgeInternalRouter({ knowledge: knowledgeStore, vectorIndex: knowledgeVec })));
  // 系统体检（2026-09-27·自检提示词第二版）：给跑在里面的 AI 一份「OwlAgent 自己现在怎么样」——版本与最近升级记录、运行状况与提醒、
  //   近几天报错归类、会话日志里的异常、各模型快慢、数据健康。只读；票只发给管理员，这里再按账号核一遍。健康读数复用 /api/health 那几个现成函数。
  const bootAt = Date.now() - Math.round(process.uptime() * 1000);
  app.use('/api/selfcheck-internal', restoreGate, lazyRouter(async () => (await import('../selfcheck/internal-routes.js')).createSelfcheckInternalRouter({
    isAdmin: (u) => auth.accounts.findByUsername(u)?.role === 'admin',
    checkup: {
      appDataRoot: roots.appDataRoot,
      distDir: path.join(moduleDir, '..'),
      publicMode: isPublicMode(),
      startedAt: bootAt,
      version: () => localBuild,
      seedManifest: () => Number(readJsonSafe<{ seedVersion?: number }>(path.join(seedDir(), 'seed-manifest.json'), {}).seedVersion) || 0,
      knowledge: knowledgeStore,
      health: () => {
        const mu = process.memoryUsage();
        const smp = buildSample(mu.rss, mu.heapUsed, v8.getHeapStatistics().heap_size_limit);
        const sup = readSupervisorLock(roots.appDataRoot);
        const dk = diskSnapshot();
        const gate = sharedEngineGate().snapshot();
        const le = lastAbnormalExit();
        return {
          ready, memTier: memTier(smp, os.totalmem()), rssMB: smp.rssMB, diskTier: dk.tier, diskLow: dk.low, loopHeartbeatAgeMs: loopHeartbeatAgeMs(),
          supervisorMissing: supervisorMissing(sup), supervisorHeartbeatAgeMs: sup.ageMs, busy: activeWorkCount(),
          engine: { active: gate.activeCount, waiting: gate.waitingCount, max: gate.maxConcurrency },
          lastExit: le ? { code: le.code, at: le.at, label: le.label } : null,
        };
      },
      alerts: () => alerts.issues(),
      keyHealth: () => keyHealthStatus(),
      usableAccounts: () => auth.accounts.list().filter((a) => auth.isUsable(a)).map((a) => a.username),
    },
  })));

  // —— 本机文件夹批量整理→知识库（篇18 大需求 / 权限 memory）：建/查/中止/续跑/删；上万文件几百G也能流式并发整理、进度可看 ——
  app.use('/api/kbtask', lazyRouter(async () => (await import('../kbtask/routes.js')).createKbTaskRouter(kbTaskManager)));

  // —— 聊天记录整理→Word 原始档案（权限 memory）：建/查/中止/导入知识库/删；定位→取钥→解密→提取→整理→出 Word 分册+总目录，可下载、可一键入库 ——
  app.use('/api/chatlog', lazyRouter(async () => (await import('../chatlog/routes.js')).createChatlogRouter(chatlogManager)));

  // —— 微信资料整理（不靠密钥·权限 memory）：建/查/中止/删；归集硬盘明文资料（分类去重·敏感不收·.dat 单独计数）→ 抽 markdown，落用户自选位置，归集好可在对话里汇编成知识库 Word ——
  app.use('/api/materials', lazyRouter(async () => (await import('../materials/routes.js')).createMaterialsRouter(materialsManager)));

  // —— 上传文件夹（云端 / 公开模式专用·权限 memory）：开暂存区/流式传文件/查用量/删；通过域名访问的用户把**自己电脑**里的文件夹上传上来，
  //   再交给「整理成知识库」跑。本地桌面模式一律 404（直接选本机文件夹，用不到上传通道，零回归）。 ——
  app.use('/api/folder-upload', lazyRouter(async () => (await import('../uploads/routes.js')).createFolderUploadRouter(uploadStaging)));

  // —— 整理成知识库 Word（权限 memory）：建/查/中止/删；把已归集的「微信资料整理」文件夹分章扩写成销售/产品/服务/品牌…知识库 Word（按目标字数撑十万字·没料不编造空书），成品落媒体目录可下载、确认后可一键导入知识库 ——
  //   云端模式认上传暂存区的 stagingId（不采信任何客户端服务器路径）；本地模式照旧用系统选择框选的本机文件夹。
  app.use('/api/kb-compile', lazyRouter(async () => (await import('../kbcompile/routes.js')).createKbCompileRouter(kbCompileManager, uploadStaging)));

  // —— 智能录屏创作系统（OwlAgent Studio·C1–C8 的 AI 编排层，权限 studio）：智能封面/海报（走生图模型）、
  //   智能字幕（分段排版或录音识别）、多模态对齐（抽帧计划/逐帧识图）、智能剪辑（EDL）。只处理调用方随请求带来的素材，
  //   不读服务器本机文件、payload 不带任何高危工具开关；录屏采集/时间轴剪辑内核由 Electron 客户端另行重写（另一份交付）。 ——
  // 工程存档（设计文档 §7.4 自动保存与恢复·一期 1.6/1.7）：新建/读/保存/自动保存/列举/删除，结构化数据文件原子落盘、
  //   按属主分目录隔离、无独立数据库。挂在 /api/studio 之前（更具体的前缀先匹配）。
  const studioProjectStore = new StudioProjectStore(roots.appDataRoot);
  app.use('/api/studio/projects', lazyRouter(async () => (await import('../studio/projects-routes.js')).createStudioProjectsRouter(studioProjectStore, mediaStore)));
  // 2.6 操作留痕审计（设计文档二期 2.6）：把每一次真正花了模型额度的高消耗智能动作（逐帧识图/剪辑推理/封面/海报/录音转字幕）
  //   留一份可回看历史，独立文件、隐私优先（只记动作码+一句人话消耗+时刻，绝不含素材）。
  const studioAuditStore = new StudioAuditStore(roots.appDataRoot);
  // 智能海报「像对话窗口一样参考本账号知识库/记忆/技能」（用户 2026-07-17）：把知识库/向量索引/技能库一并交给 studio 路由，
  //   海报生成时以视频标题+摘要作检索，复用与网页对话同一套 helper 装配账号上下文（详见 studio/routes.ts runImage 的海报分支）。
  app.use('/api/studio', lazyRouter(async () => (await import('../studio/routes.js')).createStudioRouter(modelStore, memoryStore, mediaStore, studioAuditStore, knowledgeStore, knowledgeVec, skillsStore, studioJobsManager, auth)));

  // —— 对外 OpenAI 兼容接口（05 篇模块 16 / 设置·接口服务）：管理端配密钥；/api/v1 供外部(如接微信的 OpenClaw)像调 OpenAI 一样调用本系统 ——
  //   （apiServiceStore 已随 ★T106 上移到 /api/users 挂载之前——账号停用要连它名下的密钥一起停。）
  app.use('/api/apiservice', lazyRouter(async () => (await import('../apiservice/routes.js')).createApiServiceAdminRouter(apiServiceStore)));
  app.use(
    '/api/v1',
    // #437·补齐最后一处外部通道：接口服务除 disabled_tools 外，也按绑定用户注入本角色人设+已启用技能+长期记忆（与网页/网关/定时同口径·纯提示上下文·不引入能力）。
    //   并把工具产出的文件/图片/视频落到绑定用户的媒体库、如实回传（mediaStore + auth：与属主下载闸同口径·云端属主登录后可下载；没产文件→零回归）。
    //   T131：对外接口的调用也进用量台账（记在密钥绑定的账号头上·三个出口都记）。
    lazyRouter(async () => (await import('../apiservice/routes.js')).createOpenAICompatRouter(apiServiceStore, modelStore, toolSettingsStore, personaStore, skillsStore, memoryStore, mediaStore, auth, knowledgeStore, knowledgeVec, usageStore)),
  );

  // —— 运行日志（05 篇模块 13 / 权限 logs）：列出 / 读取后端按天落盘的运行日志（按级别 / 关键字过滤）；只读 logs 目录、防穿越 ——
  const logsStore = new LogsStore(getLogDir());
  app.use('/api/logs', lazyRouter(async () => (await import('../logs/routes.js')).createLogsRouter(logsStore)));

  // —— 实时算力负载（与日志同属排障·权限 logs）：让运维/管理员一眼看出"卡"是因为占满排队、还是别的故障 ——
  //    只读、纯聚合数字（绝不含用户名/对话键，隐私安全）；前端「运行日志」面板顶部据此显示一行实时负载。
  app.get('/api/engine-load', requireAuth, requirePermission('logs'), (_req, res) => {
    // T114 常驻进程负载：**只给聚合数**（count/busy/idle/maxIdleMs），与 FairGate.snapshot 同一条隐私口径——
    //   绝不含用户名/对话键（含名的 residentWorkersSnapshot 只留给单测与内部诊断，不经任何 HTTP 出口）。
    res.json({ ...sharedEngineGate().snapshot(), residentWorkers: chatJobManager.residentWorkersAggregate() });
  });

  // —— 网关管理（05 篇模块 18 / 权限 gateways）：各外部通道的网关运行状态总览 + 健康检查；聚合 channels。
  //    ★ OA-20260819-03：按平台注入四个常驻网关运行时（微信/企微/钉钉/飞书）——列表口据此给「库存状态 vs 真在线」
  //    如实分层（库存 connected 但无循环/无心跳 → 已配置待接入，绝不挂绿）；重启＝对可重启通道停→起其循环（真生效）。——
  app.use('/api/gateways', lazyRouter(async () => (await import('../gateways/routes.js')).createGatewaysRouter(channelsStore, gatewayRuntimes)));

  // —— 工作组（05 篇模块 10 / 权限 group_chat）：房间 CRUD + 成员（AI 角色/人类）增删 + 上下文压缩配置 + 多 AI 协作回复；
  //    2026-08-23 起群聊接统一知识装配（knowledgeStore/knowledgeVec 传入，AI 成员回复也能命中用户知识库，与单聊/外部通道同一份装配逻辑）——
  const groupChatStore = new GroupChatStore(roots.appDataRoot);
  // 工作组群聊记录存储（多 AI 协作回复的上下文 + 前端群聊视图数据源）。
  const groupMessagesStore = new GroupMessagesStore(roots.appDataRoot);
  app.use(
    '/api/groupchat',
    //   T131：群聊精炼与 AI 成员回复也进用量台账（D23-A「全部模型调用入账」）。
    //   2026-09-16 群聊补齐三件：再传技能库 / 记忆库（品牌风格）/ 媒体库（品牌 LOGO），与网页对话同口径。
    lazyRouter(async () => (await import('../groupchat/routes.js')).createGroupChatRouter(groupChatStore, groupMessagesStore, modelStore, personaStore, knowledgeStore, knowledgeVec, usageStore, skillsStore, memoryStore, mediaStore, toolSettingsStore)),
  );

  // —— AI 大数据·销售线索（05 篇模块 15 / 权限 ai_big_data，默认关）：对接外部 B2B 线索接口查企业/线索；密钥加密、对外只回指纹；未配诚实提示、绝不伪造线索 ——
  //    （bigDataStore 已在上方 chat 路由前创建，供对话「找老板/KP电话」工具复用同一实例。）
  app.use('/api/bigdata', lazyRouter(async () => (await import('../bigdata/routes.js')).createBigDataRouter(bigDataStore)));

  // —— 垃圾清理与留存（05 篇模块 19 / 08 篇铁律 32 · 仅管理员 / 权限归 settings）——
  //    只扫描/清理 MediaStore 文件根（产出/媒体/上传，一人一桶）内的过期成品；默认 dryRun 预览，
  //    删前每个文件再过安全闸门（resolve 仍在根内 + 黑名单保护）。账号/记忆/配置/密钥都在该目录之外，天然隔离。
  // 第二根＝只读观察根（T113 上下文归档只统计不清理）：与 conversations.ts 同一口径 <数据根>/workspace。
  // refUrls＝T132 引用护栏的**唯一清单**：这里是「谁还在引用媒体文件」的一处真源——
  //   以后再多一个持有 /api/media URL 的库，只加这一行（改一处先摸全链）。
  const cleanupRouter = createCleanupRouter(
    new CleanupStore(mediaStore.directory, {
      observeRoot: path.join(path.dirname(mediaStore.directory), 'workspace'),
      // 2026-10-18：两个「只增不减、又不在清理白名单里」的目录，只读报数（恢复前快照 / 改名快照）
      observeDirs: [
        { name: '恢复前快照', dir: path.join(path.dirname(mediaStore.directory), '_restore-snapshots') },
        { name: '改名快照', dir: path.join(path.dirname(mediaStore.directory), 'rename-snapshots') },
        { name: '浏览器工作目录', dir: path.join(path.dirname(mediaStore.directory), 'browser-profile') },
        { name: '知识库评测产物', dir: path.join(path.dirname(mediaStore.directory), 'kb-eval') },
        // 引擎工作区（草稿/断点/中间产物）：占了几个 GB 却从来没人看见——也是只读，删不删由管理员定。
        { name: '引擎工作区', dir: path.join(path.dirname(mediaStore.directory), 'workspace') },
      ],
      workspaceRoot: path.join(path.dirname(mediaStore.directory), 'workspace'),
      // 现存对话 id（只读识别「已删对话残留工作区」的真源；读不到就一律不判，宁可不报也不误报）
      convIds: () => conversationStore.allIds(),
      refUrls: deferConversations => [
        ...outputStore.allUrlsForCleanup(),
        ...conversationStore.allMediaUrlsForCleanup(deferConversations),
        ...pendingDelivery.allFileUrlsForCleanup(),
        ...channelMessagesStore.allMediaUrlsForCleanup(),
        ...groupMessagesStore.allMediaUrlsForCleanup(),
        ...chatlogStore.allFileUrlsForCleanup(),
        ...kbCompileStore.allFileUrlsForCleanup(),
        ...studioJobsStore.allFileUrlsForCleanup(),
      ],
      sweepOrphanContent: () => mediaStore.sweepOrphanContent(),
    }),
    auth.accounts,
    // 2026-10-20（P1-1④ 第一刀）：扫描结果也落一份到盘上——进程重启后 2 分钟内再开面板仍是秒开。
    path.join(roots.appDataRoot, 'cleanup', 'scan-cache.json'),
    personaStore,
    mediaStore,
  );
  app.use('/api/cleanup', cleanupRouter);
  // 2026-10-19（审查 P1-1②）：启动稳定后（20 秒）先把清理扫描预热进 30 秒缓存——
  //   管理员第一次打开面板就不用干等十秒；预热失败只记一行、绝不影响手动扫描。unref：不挡进程退出。
  // 2026-10-20：20 秒 → 5 秒（它就绪前提只有延迟初始化 ~0.5 秒；扫描在工作线程、不冻主线程）。
  //   配合「同一口径在飞只扫一次」，用户开机后几秒内打开面板也不会撞上「两次扫描」。
  // 延后到启动 45 秒后再后台预热清理缓存，避开首屏进入与刚进页面点设置菜单的窗口（且预热本身绝不回落主线程）
  setTimeout(() => { void cleanupRouter.warm(); }, 45_000).unref();
  app.use('/api/browser', lazyRouter(async () => {
    const [{ createBrowserRouter }, { BrowserManager }] = await Promise.all([import('../browser/routes.js'), import('../browser/manager.js')]);
    const browser = new BrowserManager(roots.appDataRoot);
    coreScope.track(() => browser.close()); // 后端有序退出时由这里关浏览器（组件自己的信号处理已关掉，见 browser/manager.ts）
    return createBrowserRouter(browser, harvestStore, { resolveJobWorkspace });
  })); // 篇18§6 内置浏览器（管理员或被授予「操作浏览器」权限）+ 采集仓（T105：公开模式按账号隔离，引擎经 X-OwlAgent-Job 反查身份）

  // —— 云部署版「交付文件夹」自动清理（用户 2026-06-24 · 超留存期真删·释放磁盘）——
  //    云端多用户共用一台机、长期无人值守，<数据根>/deliveries/<用户>/<角色>/ 里的文档会越积越满、吃满磁盘；
  //    每天扫一遍，把超 60 天的旧产物**直接真删、释放磁盘**（60 天足够长，用户有充分时间先把要的下载走）。
  //    （先前曾设计"挪进回收夹只挪不删"，用户指出"换个夹子仍占磁盘、多此一举"，拍板改为到期真删。）
  //    删前每步过安全闸门：超期才删、敏感名（密钥/数据库等）绝不碰、只在 deliveries 根内、删全程写审计日志。
  //    仅云端(OWLAGENT_PUBLIC_MODE=1)启用：本机版文档落用户真实桌面、无此交付夹。
  if (isPublicMode()) {
    const sweepOnce = (): void => {
      try {
        sweepDeliveries({ appDataRoot: roots.appDataRoot, retentionDays: 60 });
      } catch (e) {
        log.warn('交付文件夹自动清理失败（不影响其它功能）：' + (e as Error).message);
      }
    };
    // 启动后延迟首扫（不阻塞启动），之后每天一扫；两个定时器都 unref，绝不拖住进程退出。
    const firstSweep = setTimeout(sweepOnce, 60_000);
    firstSweep.unref?.();
    const sweepTimer = coreScope.scopedInterval(sweepOnce, 24 * 3600_000);
    sweepTimer.unref?.();

    // 上传文件夹暂存区清理（云端专用）：用户上传本地文件夹→整理完就该释放服务器磁盘。超时（默认 24h）的整个删掉。
    //   启动后 ~1.5 分钟首扫（错开交付夹首扫），之后每 6 小时一扫；两定时器都 unref，绝不拖住进程退出。
    const sweepStagingOnce = (): void => {
      try {
        uploadStaging.sweep();
      } catch (e) {
        log.warn('上传暂存区自动清理失败（不影响其它功能）：' + (e as Error).message);
      }
    };
    const firstStagingSweep = setTimeout(sweepStagingOnce, 90_000);
    firstStagingSweep.unref?.();
    const stagingSweepTimer = coreScope.scopedInterval(sweepStagingOnce, 6 * 3600_000);
    stagingSweepTimer.unref?.();
  }

  // —— 占位：受保护业务接口（P1 起在此注册，务必在“兜底反向代理”之前）——
  // —— 占位：兜底反向代理 → 引擎网关（P2 接入，必须最后注册）——

  // —— 模块 A·出厂播种器：绑定到上面 bootstrap **已建的真 store 实例**（KnowledgeStore 唯一写者，绝不另建第二个写者）。
  //   runFactorySeeding 交给 index.ts heavyInit 异步调（本地首启 / 云端管理员启动）；seedAccount 后绑给登录钩子（云端用户首登）。
  //   第三个参数：开机补播只补「账号还在且能用」的（2026-09-27 F-07：一直保持登录的账号等不到登录钩子，出厂种子升版的增量一直没补上）。
  const { runFactorySeeding, seedAccount, seedRolesForAccount, restoreRolesForAccount } = makeFactorySeeder(roots.appDataRoot, {
    personas: personaStore,
    memory: memoryStore,
    knowledge: knowledgeStore,
    skills: skillsStore,
  }, () => auth.accounts.list().filter((a) => auth.isUsable(a)).map((a) => a.username));
  seedAccountHook = seedAccount;
  seedRolesHook = seedRolesForAccount; // #6e 建用户即按勾选播种内置角色（绑上面 /api/users 的后绑 hook）
  restoreRolesHook = restoreRolesForAccount; // #6d 恢复出厂配置（绑上面 /api/users 的后绑 hook）

  // —— 静态托管前端 + SPA 首页回退；前端未构建时回退到内置“启动中/自检”页 ——
  await mountStatic(app);
  probes.routesReady = true; // 只表示业务路由已装配。ready 仍等待播种和后台初始化。

  return { runFactorySeeding, runDeferredInit };
}

function frontendDistDir(): string {
  return process.env.OWLAGENT_FRONTEND_DIST
    ? path.resolve(process.env.OWLAGENT_FRONTEND_DIST)
    : path.resolve(moduleDir, '../../../frontend/dist');
}

async function mountStatic(app: Express): Promise<void> {
  const dist = frontendDistDir();
  const available = await waitForFrontend(app, dist, startingPageHtml);
  mountSplashProbe(app);
  // 静态资源(hash 文件名)可长缓存；index.html **绝不缓存**（no-store·黑盒 OA-20260819-02），确保每次拿最新版（防旧版残留）。
  //   升级包就地把前端 dist 用 /MIR 镜像（旧 chunk 被清），旧标签页再点懒加载面板会撞上 chunk 404——
  //   恢复链＝index.html no-store（普通刷新必拿新入口）+ 前端 chunk 加载失败兜底（温和提示+只自动重载一次，
  //   见 frontend/src/utils/chunkRecovery.ts）。谁把 no-store 改回缓存，旧标签页就又只能靠手动新开标签页恢复。
  app.use(servePdfWorker(dist));
  app.use(
    express.static(dist, {
      setHeaders: (res, filePath) => {
        // 口径集中在 core/static-cache.ts（可单测）：index.html → no-store；推荐技能目录 → 5 分钟；assets 不设长缓存。
        const cc = cacheControlFor(filePath);
        if (cc) res.setHeader('Cache-Control', cc);
      },
    }),
  );
  app.get('/{*splat}', (req, res, next) => { // Express 5：通配符须具名（path-to-regexp v8）；{*splat} 连根路径 / 一起匹配，与 4.x 的 '*' 同覆盖
    if (req.path.startsWith('/api/')) return next();
    // ★ 黑盒报告 BUG-27：带扩展名的资源请求（/assets/*.js|css…）文件不存在时绝不能用 index.html 冒充 200——
    //   运行中重建换了 hash 文件名，旧页面的懒加载块请求会拿到 HTML、浏览器解析失败白屏；如实 404，刷新即恢复。
    if (path.posix.extname(req.path)) {
      res.status(404).type('text/plain').send('资源不存在（可能刚更新过版本，刷新页面即可）');
      return;
    }
    res.setHeader('Cache-Control', 'no-store'); // SPA 回退给的也是 index.html——同口径绝不缓存
    res.sendFile(path.join(dist, 'index.html'), { dotfiles: 'allow' }); // Express 5 的 send 1.x 按绝对路径逐段查「.」开头目录并回 404：安装在带点的目录里整站首页会打不开——固定文件、显式放行
  });
  if (available) log.info(`已托管前端静态产物：${dist}`);
  else log.warn('网页入口或资源还未就绪。已启用自检页，文件补齐后会自动显示首页。');
}

/** 深色科技风“启动中 / 后端自检”页：呼应 10 篇“准备引擎要有明确提示、别让用户以为卡死”。 */
function startingPageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>OwlAgent · 正在准备</title>
<style>
  :root { --bg:#0c0f17; --fg:#eef2fb; --dim:#98a2b8; --accent:#7c9eff; --ok:#5fd0a8; }
  * { box-sizing:border-box; }
  html { height:100%; }
  body {
    background: radial-gradient(900px 600px at 50% 12%, rgba(124,158,255,0.12) 0%, var(--bg) 55%) fixed, var(--bg);
    color: var(--fg);
    font-family: system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
    display:flex; align-items:center; justify-content:center; min-height:100%;
    margin:0; overflow-wrap:anywhere;
  }
  .grid {
    position:fixed; inset:0; pointer-events:none;
    background:radial-gradient(600px 600px at 50% 30%, rgba(124,158,255,0.08), transparent 60%);
  }
  .card { position:relative; text-align:center; box-sizing:border-box; max-width:100%; padding:40px clamp(16px,6vw,56px); }
  .title {
    font-size:34px; font-weight:700; letter-spacing:2px;
    background:linear-gradient(90deg,#b9c8ff,#7c9eff 55%,#a78bfa);
    -webkit-background-clip:text; background-clip:text; color:transparent;
    text-shadow:0 0 36px rgba(124,158,255,.3);
  }
  .subtitle { margin-top:6px; color:var(--dim); font-size:13px; letter-spacing:3px; text-transform:uppercase; }
  .dots { margin:30px auto 14px; display:flex; gap:9px; justify-content:center; }
  .dots i { width:9px; height:9px; border-radius:50%; background:var(--accent); display:block;
            box-shadow:0 0 14px var(--accent); animation:pulse 1.2s ease-in-out infinite; }
  .dots i:nth-child(2){ animation-delay:.18s } .dots i:nth-child(3){ animation-delay:.36s }
  @keyframes pulse { 0%,100%{ transform:scale(.6); opacity:.35 } 50%{ transform:scale(1); opacity:1 } }
  .status { color:var(--dim); font-size:14px; min-height:20px; }
  .status.ok { color:var(--ok); }
  @media (prefers-reduced-motion: reduce){ .dots i{ animation:none } }
</style>
</head>
<body>
  <div class="grid"></div>
  <div class="card">
    <div class="title">OwlAgent</div>
    <div class="subtitle">启动自检</div>
    <div class="dots"><i></i><i></i><i></i></div>
    <div class="status" id="s" role="status">正在准备运行环境…</div>
  </div>
<script>
  var s = document.getElementById('s');
  var t0 = Date.now();
  var hinted = false;
  async function tick(){
    var waitingForSite = false;
    var waited = Math.round((Date.now() - t0) / 1000);
    try {
      var r = await fetch('/api/health', { cache:'no-store', signal: AbortSignal.timeout(8000) });
      var j = await r.json();
      // T11：后端起来了、但上一次是异常退出——在这页就如实说一句（本页只提示、不做确认，
      //   「知道了」由正式界面那条横幅点，绝不在这里把记录消费掉让用户在主界面看不到）。
      if (j && j.lastAbnormalExit && !window.__owlExitShown) {
        window.__owlExitShown = true;
        var w = document.createElement('div');
        w.style.cssText = 'margin-top:14px;color:#f2c94c;font-size:13px;line-height:1.8;text-align:left;max-width:520px';
        w.textContent = '上次异常退出：' + (j.lastAbnormalExit.label || '') + '（exit=' + j.lastAbnormalExit.code + '）'
          + (j.lastAbnormalExit.dir ? '，取证目录 ' + j.lastAbnormalExit.dir : '');
        document.querySelector('.card').appendChild(w);
      }
      if (j && j.ready) {
        waitingForSite = true;
        s.textContent = '后台已就绪。正在等待网页文件，文件齐全后会自动打开首页。';
        // 占位页也返回 200。只有网页资源齐全后，启动探针才返回 SVG。
        var probe = await fetch('/favicon.svg?owlagent=start', { method:'HEAD', cache:'no-store', signal: AbortSignal.timeout(8000) });
        if (probe.ok && (probe.headers.get('content-type') || '').startsWith('image/svg+xml')) {
          location.reload();
          return;
        }
      } else {
        s.textContent = '正在准备运行环境，已等' + waited + '秒。';
      }
    } catch (e) {
      s.textContent = '正在连接后台，已等' + waited + '秒。';
    }
    // 超时自救提示（T14·2026-09-03）：45 秒还没就绪就给出路，绝不让用户干等到怀疑死机
    if (!hinted && waited >= 45) {
      hinted = true;
      var h = document.createElement('div');
      h.style.cssText = 'margin-top:18px;color:#f2c94c;font-size:13px;line-height:1.9;text-align:left;max-width:520px';
      h.innerHTML = waitingForSite
        ? '<b>未找到完整的网页文件</b><br>正在安装或编译时，请等它完成。<br>' +
          '使用安装包时，请检查是否已完整解压。<br>使用源码时，请在源码目录依次运行 <code>npm ci</code> 和 <code>npm run build</code>。'
        : '<b>启动比平时慢，可以这样自救：</b><br>' +
        '① 再等 1 分钟（首次启动或更新后要准备运行环境，属正常）；<br>' +
        '② 仍无进展：${platformHints().restart}；<br>' +
        '③ 还不行：把启动窗口里最后几行文字截图发技术支持，别反复重启。';
      document.querySelector('.card').appendChild(h);
    }
    setTimeout(tick, 1500);
  }
  tick();
</script>
</body>
</html>`;
}
