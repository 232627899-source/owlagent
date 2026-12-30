import v8 from 'node:v8';
import os from 'node:os';
import { createLogger } from './logger.js';
import { healthSampleLine, appendHealthSample, memoryJump } from './health-history.js';
import { activeWorkCount } from '../runtime/inflight.js'; // T97：rss-high 告警要如实注明「此刻在跑几个活」

/**
 * 内存看护（用户 2026-07-06·"设计 100 张海报时后端整个崩溃、要重启，云端尤其致命"）：
 *
 * 背景：全局异常网（index.ts installGlobalSafetyNet）已让普通 JS 异常不再压垮进程——它们只记日志。
 * 于是"静默崩溃、日志里一条都没有"只剩一种可能：**致命内存耗尽**（V8 堆到顶 → 打印 "FATAL ERROR:
 * ... heap out of memory" 到 stderr 后**直接 abort**，任何 JS 都来不及跑，所以应用日志里空空如也）。
 *
 * 这个看护做的事很克制、零风险：进程内每隔一段时间量一次内存（常驻内存 RSS + V8 堆已用/上限），
 *   · 记住峰值（高水位），显著长高才记一条 INFO；
 *   · 一旦堆已用逼近上限（默认 85%）就提前打 WARN——把原本"悄无声息的崩溃"变成"崩溃前有迹可循"，
 *     下次再崩，日志里就能看到内存一路爬升到红线的轨迹，从而定位到底是谁在吃内存（用户："找出原因"）。
 *
 * 它只观测、只记日志，绝不改任何行为、绝不回收/干预——纯诊断，绝不引入新风险（安全先行）。
 * 真正让崩溃"可自愈"（自动重启）、"可复现原因"（把 stderr 的 FATAL 落盘）由外层启动器守护完成，两者互补。
 */
const log = createLogger('mem');

const MB = 1024 * 1024;

export interface MemSample {
  /** 常驻内存（含各工作线程与原生 ONNX 缓冲），MB。 */
  rssMB: number;
  /** V8 堆已用，MB。 */
  heapUsedMB: number;
  /** V8 堆上限（受 --max-old-space-size 影响），MB。 */
  heapLimitMB: number;
  /** 堆已用 / 堆上限，夹在 [0,1]。 */
  ratio: number;
  /** 堆总容量（不含 external），MB——与「堆已用」一起看才知道是「真用了」还是「还没回收」。 */
  heapTotalMB?: number;
  /** 进程外内存（Buffer / native 绑定），MB——大包传输与图片解码主要吃这里。 */
  externalMB?: number;
  /** external 里属于 ArrayBuffer 的那部分，MB——定位「是不是大文件整份进内存」最直接的一格。 */
  arrayBuffersMB?: number;
}

/** 纯函数：把原始字节数折算成 MB 采样（可脱离真实进程单测）。 */
export function buildSample(
  rssBytes: number,
  heapUsedBytes: number,
  heapLimitBytes: number,
  extra?: { heapTotalBytes?: number; externalBytes?: number; arrayBuffersBytes?: number },
): MemSample {
  const mb = (n?: number): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n / MB) : undefined);
  const rssMB = Math.round(rssBytes / MB);
  const heapUsedMB = Math.round(heapUsedBytes / MB);
  const heapLimitMB = Math.round(heapLimitBytes / MB);
  const ratio = heapLimitBytes > 0 ? Math.min(1, Math.max(0, heapUsedBytes / heapLimitBytes)) : 0;
  const sample: MemSample = { rssMB, heapUsedMB, heapLimitMB, ratio };
  // 2026-10-18：把「常驻到底吃在哪」一并带出来（纯诊断，缺失就不带那几格，绝不改变判档）
  const heapTotalMB = mb(extra?.heapTotalBytes);
  const externalMB = mb(extra?.externalBytes);
  const arrayBuffersMB = mb(extra?.arrayBuffersBytes);
  if (heapTotalMB !== undefined) sample.heapTotalMB = heapTotalMB;
  if (externalMB !== undefined) sample.externalMB = externalMB;
  if (arrayBuffersMB !== undefined) sample.arrayBuffersMB = arrayBuffersMB;
  return sample;
}

export interface MonitorState {
  /** 常驻内存高水位（MB）。 */
  highRssMB: number;
  /** 堆已用高水位（MB）。 */
  highHeapMB: number;
  /** 上次告警的时间戳（毫秒）；用于把"逼近上限"的 WARN 限流，不刷屏。 */
  lastWarnAtMs: number;
}

export interface Decision {
  /** 逼近上限时的告警文案（否则不带）。 */
  warn?: string;
  /** 内存显著创新高时的提示文案（否则不带）。 */
  info?: string;
  /** 更新后的看护状态（高水位/告警时间随之推进）。 */
  state: MonitorState;
}

/** 显著长高才记一条（避免每 30 秒都记）：高水位至少再涨这么多 MB 才算"新高"。 */
const HIGH_WATER_STEP_MB = 128;
/** 逼近上限告警的最短间隔（毫秒）：限流，避免持续高位时刷屏。 */
const WARN_COOLDOWN_MS = 60_000;

/** T97 · 内存档位：normal（安稳）/ high（堆 ≥85%）/ critical（堆 ≥95%）/ rss-high（常驻吃掉整机 ≥60%）。 */
export type MemTier = 'normal' | 'high' | 'critical' | 'rss-high';

/** 堆「偏高」的门槛（含等号）——与 startMemoryMonitor 默认 warnRatio 同一把尺。 */
const HEAP_HIGH = 0.85;
/** 堆「临界」的门槛（含等号）：再涨一点就是 FATAL abort，最该先说。 */
const HEAP_CRITICAL = 0.95;
/** 常驻内存吃掉整机的门槛（含等号）：这台机器被我们占满了。 */
const RSS_HIGH_OF_TOTAL = 0.6;

/**
 * 纯函数：档位背后的**全部事实**（一条信息都不丢）。健康接口与将来的换血判据都读它，
 * `memTier` 只是它 `tier` 字段的对外别名——单枚举必然丢信息（堆 96% 且 RSS 70% 时
 * 'critical' 会把 rss-high 吃掉），所以两者并存：既满足「四档」口径，又不丢任何信号（铁律 0）。
 * `totalMemBytes <= 0`（取不到整机内存）⇒ 只判堆档，绝不因除零谎报 rss-high。
 */
export function memFacts(
  sample: MemSample,
  totalMemBytes: number,
): { tier: MemTier; heapPct: number; rssPct: number; heapHigh: boolean; heapCritical: boolean; rssHigh: boolean } {
  const heapPct = Math.round(sample.ratio * 100);
  const total = Number.isFinite(totalMemBytes) && totalMemBytes > 0 ? totalMemBytes : 0;
  const rssRatio = total > 0 ? (sample.rssMB * MB) / total : 0;
  const rssPct = Math.round(rssRatio * 100);
  const heapCritical = sample.ratio >= HEAP_CRITICAL;
  const heapHigh = sample.ratio >= HEAP_HIGH;
  // rss 档按**显示到的整数百分比**判（rssPct ≥ 60），而不是拿浮点比 0.60：采样已把字节取整成 MB，
  //   16GB 机器上「恰好 60%」折成 MB 后是 59.9975%，用浮点比会把边界上那一档挡在门外，
  //   于是告警文案写着 60% 却不告警——判据与说法必须是同一把尺（诚实收口）。
  const rssHigh = total > 0 && rssPct >= Math.round(RSS_HIGH_OF_TOTAL * 100);
  // 优先级 critical > rss-high > high > normal：堆到 95% 是「下一秒可能 FATAL abort」的即刻风险，
  //   RSS 吃掉整机 60% 是「这台机器被我们占满了」的中期风险，后者比「堆 85%」更值得先说。
  const tier: MemTier = heapCritical ? 'critical' : rssHigh ? 'rss-high' : heapHigh ? 'high' : 'normal';
  return { tier, heapPct, rssPct, heapHigh, heapCritical, rssHigh };
}

/**
 * 纯函数：把一次采样折成「内存档位」（四档，边界含等号：high≥85%、critical≥95%、rss-high≥整机 60%）。
 *
 * 【候选池·堆临界优雅换血（尚未实现，触发条件在此冻结）】docs/decisions.md 第三节候选池同款一行。
 * 四条**同时**成立才允许自我换血（走 T94 关停链让监督器拉起）：
 *   ① memTier(sample, os.totalmem()) === 'critical'（堆 ≥95%）；
 *   ② busy === 0（activeWorkCount()＝网页作业＋通道/定时/接口/RPA 在途，一个都不许有）；
 *   ③ 本进程连续运行 ≥7 天；④ 本机时间在凌晨 02:00–05:00。
 * 有任何一个活在跑就**绝不动**——宁可继续告警，也绝不砍掉用户正在生成的东西（铁律 0）。
 * 触发时机见 docs/decisions.md：「堆 95% 告警真实出现 1 次，或进程内存超 2GB 持续 10 分钟」。
 */
export function memTier(sample: MemSample, totalMemBytes: number): MemTier {
  return memFacts(sample, totalMemBytes).tier;
}

/**
 * 纯函数：常驻内存吃掉整机 60% 以上时的 WARN 与限流（60s，与 WARN_COOLDOWN_MS 同一把尺）。
 * 文案带上「此刻在跑几个活」——便于判断「是任务在吃」还是「泄漏在涨」（同样的 RSS，有活在跑与空闲，
 * 结论完全相反）。不够门槛/还在冷却期内 ⇒ 不出文案，`at` 原样回传。
 */
export function decideRssWarn(
  sample: MemSample,
  totalMemBytes: number,
  lastRssWarnAtMs: number,
  nowMs: number,
  busy: number,
): { warn?: string; at: number } {
  const f = memFacts(sample, totalMemBytes);
  if (!f.rssHigh) return { at: lastRssWarnAtMs };
  if (nowMs - lastRssWarnAtMs < WARN_COOLDOWN_MS) return { at: lastRssWarnAtMs };
  const totalMB = Math.round(totalMemBytes / MB);
  return {
    warn:
      `常驻内存偏高：本进程 ${sample.rssMB}MB / 整机 ${totalMB}MB（${f.rssPct}%），此刻在跑 ${busy} 个活。` +
      (busy > 0
        ? '有活在跑时占得多属正常，活跑完若不回落再怀疑泄漏。'
        : '一个活都没跑还占这么多，八成有东西没释放（内存泄漏）——请把这条连同时间点一起报上来。'),
    at: nowMs,
  };
}

/**
 * 纯函数：给定本次采样 + 既有状态 + 当前时刻 + 告警阈值，决定"记不记、记什么"，并回新状态。
 * 抽成纯函数是为了能确定性单测（门禁）：逼近上限必告警且限流、内存创新高只在显著长高时记。
 */
export function decide(sample: MemSample, state: MonitorState, nowMs: number, warnRatio: number): Decision {
  let { highRssMB, highHeapMB } = state;
  const lastWarnAtMs = state.lastWarnAtMs;
  let newHigh = false;
  if (sample.rssMB > highRssMB + HIGH_WATER_STEP_MB) {
    highRssMB = sample.rssMB;
    newHigh = true;
  }
  if (sample.heapUsedMB > highHeapMB + HIGH_WATER_STEP_MB) {
    highHeapMB = sample.heapUsedMB;
    newHigh = true;
  }
  const next: MonitorState = { highRssMB, highHeapMB, lastWarnAtMs };
  // 逼近上限优先：这是"崩溃前的红线预警"，最有诊断价值。
  if (sample.ratio >= warnRatio && nowMs - lastWarnAtMs >= WARN_COOLDOWN_MS) {
    next.lastWarnAtMs = nowMs;
    const pct = Math.round(sample.ratio * 100);
    return {
      warn:
        `内存占用偏高：堆已用 ${sample.heapUsedMB}MB / 上限 ${sample.heapLimitMB}MB（${pct}%），` +
        `常驻内存 ${sample.rssMB}MB。逼近上限可能触发崩溃——若正在跑大任务（如批量出图/长文），请留意；` +
        `崩溃后启动器会自动重启、恢复服务。`,
      state: next,
    };
  }
  if (newHigh) {
    return {
      // 2026-10-18：新高时把「吃在哪」一并记下——只有常驻与堆已用时，577MB 分不清是 JS 对象、
      //   还是大缓冲没放（external/arrayBuffers 才是图片/文件整份进内存的指纹）。缺失的格不带，绝不编造。
      info:
        `内存新高：常驻 ${sample.rssMB}MB，堆已用 ${sample.heapUsedMB}MB / 上限 ${sample.heapLimitMB}MB`
        + (sample.heapTotalMB !== undefined ? `（堆总量 ${sample.heapTotalMB}MB` : '')
        + (sample.externalMB !== undefined ? `${sample.heapTotalMB !== undefined ? ' · ' : '（'}external ${sample.externalMB}MB` : '')
        + (sample.arrayBuffersMB !== undefined ? ` · arrayBuffers ${sample.arrayBuffersMB}MB` : '')
        + (sample.heapTotalMB !== undefined || sample.externalMB !== undefined ? '）' : ''),
      state: next,
    };
  }
  return { state: next };
}

let timer: NodeJS.Timeout | null = null;
let monitorState: MonitorState = { highRssMB: 0, highHeapMB: 0, lastWarnAtMs: 0 };
/** T97：rss-high 那条 WARN 的上次时刻（与堆档告警各自限流，互不干扰）。 */
let rssWarnAtMs = 0;
/** 每次采样的真实最高值（2026-09-27 自检深挖：回顾原先报的是「新高」台阶值——要比上次高出 128MB 才更新，
 *  于是 19 条回顾里 10 条写「堆最高 0MB」、常驻最高也比真实峰值低一截）。台阶只管要不要打「新高」那一行，回顾用这个。 */
let truePeak = { rssMB: 0, heapMB: 0 };

/** 纯函数：把一次采样并进真实峰值。 */
export function foldPeak(peak: { rssMB: number; heapMB: number }, sample: Pick<MemSample, 'rssMB' | 'heapUsedMB'>): { rssMB: number; heapMB: number } {
  return { rssMB: Math.max(peak.rssMB, sample.rssMB), heapMB: Math.max(peak.heapMB, sample.heapUsedMB) };
}

/** 当前堆上限（MB）：受启动器的 --max-old-space-size 影响；用于日志与告警。 */
export function heapLimitMB(): number {
  return Math.round(v8.getHeapStatistics().heap_size_limit / MB);
}

function sampleOnce(warnRatio: number): void {
  try {
    const mu = process.memoryUsage();
    const limit = v8.getHeapStatistics().heap_size_limit;
    const sample = buildSample(mu.rss, mu.heapUsed, limit, {
    heapTotalBytes: mu.heapTotal,
    externalBytes: mu.external,
    arrayBuffersBytes: mu.arrayBuffers,
  }); // 2026-10-18：新高时一并记「堆总量 / external / arrayBuffers」，用来分清是真对象还是大缓冲
    truePeak = foldPeak(truePeak, sample);
    const d = decide(sample, monitorState, Date.now(), warnRatio);
    monitorState = d.state;
    if (d.warn) log.warn(d.warn);
    else if (d.info) log.info(d.info);
    // T97：常驻内存吃掉整机 60% 以上，单独 WARN 一次（60s 限流），并注明此刻在跑几个活——
    //   便于判断「是任务在吃还是泄漏在涨」。堆档告警照旧走上面的 decide，两者互不干扰。
    const rw = decideRssWarn(sample, os.totalmem(), rssWarnAtMs, Date.now(), activeWorkCount());
    rssWarnAtMs = rw.at;
    if (rw.warn) log.warn(rw.warn);
  } catch {
    // 观测失败绝不连累主服务：吞掉即可，下个周期再试。
  }
}

/**
 * 启动内存看护。默认每 30 秒巡检、堆用到 85% 上限告警。定时器 unref——绝不因看护拖住进程退出
 * （测试/e2e 里正常结束，与向量工作线程 unref 同一铁律）。重复调用幂等（只装一个定时器）。
 */
export function startMemoryMonitor(opts?: { intervalMs?: number; warnRatio?: number; historyDir?: string }): void {
  if (timer) return;
  const intervalMs = Math.max(5_000, opts?.intervalMs ?? 30_000);
  const warnRatio = Math.min(0.99, Math.max(0.5, opts?.warnRatio ?? 0.85));
  const limitMB = heapLimitMB();
  log.info(
    `内存看护已启动：堆上限约 ${limitMB}MB，每 ${Math.round(intervalMs / 1000)} 秒巡检一次；` +
      `逼近 ${Math.round(warnRatio * 100)}% 会提前告警，便于崩溃前留痕、事后定位。`,
  );
  timer = setInterval(() => sampleOnce(warnRatio), intervalMs);
  timer.unref();
  // 2026-10-21（云上空闲时崩过两次、死前日志空白）：每 10 分钟落一行健康快照，事后有据可查。
  if (opts?.historyDir) {
    let lastRss: number | undefined;
    const hist = setInterval(() => {
      try {
        const mu = process.memoryUsage();
        const jump = memoryJump(mu.rss / 1048576, lastRss);
        lastRss = mu.rss / 1048576;
        if (jump) log.warn(`${jump}（此刻在跑 ${activeWorkCount()} 个活）——若是空闲时长的，多半是泄漏，留一行备查`);
        appendHealthSample(opts.historyDir as string, healthSampleLine({
          rssMB: mu.rss / 1048576,
          heapUsedMB: mu.heapUsed / 1048576,
          externalMB: mu.external / 1048576,
          arrayBuffersMB: mu.arrayBuffers / 1048576,
          uptimeSec: process.uptime(),
          activeJobs: activeWorkCount(),
          vectorWorker: false,
          vectorModel: false,
        }));
      } catch { /* 诊断失败静默 */ }
    }, 10 * 60_000);
    hist.unref?.();
  }
}

/** 停止看护（优雅关停时调；幂等）。 */
export function stopMemoryMonitor(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** 当前高水位（MB）：常驻内存与堆各自的真实峰值（每次采样都算，不按台阶）。 */
export function memoryHighWater(): { rssMB: number; heapMB: number } {
  return { rssMB: Math.max(truePeak.rssMB, monitorState.highRssMB), heapMB: Math.max(truePeak.heapMB, monitorState.highHeapMB) };
}

/** 关停/排障时回顾一次内存峰值——留一条"这次运行到过多高"的记录。 */
export function logMemoryHighWater(): void {
  const hw = memoryHighWater();
  if (hw.rssMB > 0 || hw.heapMB > 0) {
    log.info(`内存峰值回顾：常驻最高 ${hw.rssMB}MB，堆最高 ${hw.heapMB}MB，堆上限约 ${heapLimitMB()}MB`);
  }
}

/** 仅供测试：复位看护内部状态（不影响定时器）。 */
export function __resetMonitorStateForTest(): void {
  monitorState = { highRssMB: 0, highHeapMB: 0, lastWarnAtMs: 0 };
  rssWarnAtMs = 0;
  truePeak = { rssMB: 0, heapMB: 0 };
}
