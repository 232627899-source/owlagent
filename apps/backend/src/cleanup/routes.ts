import { Router } from 'express';
import { requireAuth, requireAdmin, getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import { loadScanCache, saveScanCache } from './scan-cache.js';
import { CleanupSafetyError, CleanupPreviewChangedError, CleanupStore } from './store.js';
import type { AccountStore } from '../auth/accounts.js';
import type { PersonaStore } from '../personas/store.js';
import type { MediaStore } from '../media/store.js';

/**
 * 垃圾清理与留存（05 篇模块 19 / 08 篇铁律 32 · 仅管理员 / 权限归 settings）。
 *
 *   GET  /scan?olderThanDays=7   扫描白名单目录，回总占用/各用户占用/无主桶/过期清单。**只读，绝不删。**
 *   POST /clean { olderThanDays, dryRun, onlyOrphans, includeReferenced }   dryRun=true（默认）只预览；dryRun=false 才真删。
 *         onlyOrphans=true＝无主专项：**只**清无主桶（已删账号残留目录）、过期文件一个字节不碰。
 *         includeReferenced=true＝连同「仍被对话 / 产出记录引用」的过期文件一起删（默认 false：这类文件只统计、不删）。
 *
 * 鉴权：仅管理员可用。虽权限归 settings，但删文件影响全体用户数据，故在路由层硬性 requireAdmin，
 * 不靠 requirePermission('settings')——避免被授予 settings 的普通用户也能删别人文件。
 */

const log = createLogger('cleanup');

/** 路由 + 预热句柄（2026-10-19 审查 P1-1②）：`warm()` 用同一份 store 与同一份缓存先跑一遍，
 *  管理员第一次打开清理面板就直接命中（本机实测冷扫 10 秒 → 命中 6 毫秒）。 */
export type CleanupRouter = Router & { warm: () => Promise<void> };

export function createCleanupRouter(
  store: CleanupStore,
  accounts?: AccountStore,
  cacheFile?: string,
  personas?: Pick<PersonaStore, 'allWorkspaceKeys'>,
  media?: Pick<MediaStore, 'userSeg'>,
): CleanupRouter {
  const r = Router();
  /**
   * 扫描结果短缓存（2026-10-18）：一次扫描 ~6.5 秒，而面板常被「开→关→再开」。
   * 30 秒内同样的口径直接回缓存；**真删之后立刻失效**（绝不能拿着删之前的数字告诉人「还剩多少」）。
   */
  // 2026-10-19（审查 P1-1 补充）：原来只缓存**一个**口径，换个阈值再换回来就要重扫 7 秒。
  //   改成按口径分桶（键＝天数+在册账号名单），每个口径各自 2 分钟；真删过仍整表清空（数字必须立刻作废）。
  //   代价：每个口径一份响应（约 100KB × 几个），可以忽略。
  const scanCache = new Map<string, { at: number; data: unknown }>();
  // 2026-10-20（P1-1④ 续）：同一口径的扫描**在飞时只跑一次**——预热（启动 5 秒后）与用户打开面板可能同时发生，
  //   原实现会各扫一遍（各 ~7 秒、各占一个工作线程）。这里按口径登记在飞 Promise，后来者直接等同一份结果。
  const inflight = new Map<string, Promise<unknown>>();
  let generation = 0;
  // 2026-10-20（P1-1④·第一刀）：把缓存也落一份到盘上——进程重启后 2 分钟内打开面板仍是秒开。
  //   陈旧风险与内存缓存同口径（TTL 2 分钟 + 响应里带 cached/cachedAt），不额外放宽。
  if (cacheFile) {
    for (const [k, v] of loadScanCache(cacheFile)) scanCache.set(k, v);
  }
  // 2026-10-19（审查 P1-1② 续）：30 秒改 120 秒——预热在启动 20 秒后跑，原来 30 秒的窗口意味着
  //   「管理员在开机后 1 分钟内打开」才吃得到；改成 2 分钟后命中率高得多。
  //   旧数字的风险用**如实显示**兜住：命中缓存时响应里带 cached/cachedAt，面板写清「缓存结果 · N 秒前」。
  const SCAN_CACHE_MS = 120_000;
  r.use(requireAuth, requireAdmin);

  const liveBuckets = (): string[] | undefined => {
    if (!accounts) return undefined;
    try {
      const keys = new Set<string>();
      for (const account of accounts.list()) {
        for (const key of [account.profileDir, account.username, ...(personas?.allWorkspaceKeys(account.username) || [])]) {
          if (key) keys.add(media ? media.userSeg(key) : key);
        }
      }
      return [...keys];
    } catch (e) {
      throw new CleanupSafetyError('活跃账号或角色名录不可完整读取，已停止本次清理', { cause: e });
    }
  };

  // 扫描：只读统计 + 无主桶识别 + 过期清单（路径对外脱敏/相对）。
  // 2026-10-18：四万多个文件的 stat 实测要 ~7 秒，跑在主线程会把整个后端（含正在流式的对话）冻住——
  //   故整段搬到工作线程；线程起不来或出错就回落主线程（面板照常能开，绝不因为优化把功能搞没）。
  /** 一次扫描（缓存命中直接回）。handler 与预热共用这一处，口径绝不会分叉。后台预热禁止回落主线程，防止冷启动期把整个 HTTP 服务冻住数秒。 */
  const runScan = async (olderThanDays: unknown, opts?: { allowMainThreadFallback?: boolean; force?: boolean }): Promise<unknown> => {
    const allowFallback = opts?.allowMainThreadFallback !== false;
    const live = liveBuckets();
    // 2026-10-19（审查 P1-1②）：缓存键必须与面板打开时**逐字同口径**——面板默认 7 天（CleanupPanel 的 days=ref(7)），
    //   预热传的是 undefined；不归一的话预热写进「""」、面板查「"7"」，永远是两次扫描。
    //   normalizeDays 与 store 的默认值同一口径（缺省 7），所以这里归一一次就够。
    const days = CleanupStore.normalizeDays(olderThanDays);
    const key = JSON.stringify([days, live ?? null]);
    const hit = opts?.force ? undefined : scanCache.get(key);
    const age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < SCAN_CACHE_MS) {
      return { ...(hit.data as Record<string, unknown>), cached: true, cachedAt: hit.at };
    }
    const stale = hit && age < 24 * 3600 * 1000;
    let running = inflight.get(key);
    if (!running) {
      const started = generation;
      const task = (async () => {
        let data: unknown;
        try {
          data = await store.scanOffThread(days, live);
        } catch (e) {
          if (!allowFallback || stale) throw e;
          log.warn('清理扫描工作线程不可用，回落主线程：' + (e as Error).message);
          data = store.scan(days, live);
        }
        if (started !== generation) return runScan(days, opts);
        const at = Date.now();
        scanCache.set(key, { at, data });
        if (cacheFile) saveScanCache(cacheFile, scanCache, { now: at, ttlMs: SCAN_CACHE_MS });
        return { ...(data as Record<string, unknown>), cached: false, cachedAt: at };
      })();
      running = task;
      inflight.set(key, task);
      const finish = () => {
        if (inflight.get(key) === task) inflight.delete(key);
      };
      void task.then(finish, finish);
      if (stale) void task.catch(e => log.warn('清理扫描后台刷新失败，保留旧结果：' + (e as Error).message));
    }
    if (hit && stale) return { ...(hit.data as Record<string, unknown>), cached: true, stale: true, cachedAt: hit.at };
    return running;
  };
  r.get('/scan', async (req, res) => {
    const q = req.query as Record<string, unknown>;
    res.json(await runScan(q.olderThanDays, { force: q.force === '1' }));
  });

  // 清理：默认 dryRun 预览；dryRun=false 才真删，删前每个文件再过安全闸门。
  r.post('/clean', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const live = liveBuckets();
      if ((body.onlyOrphans === true || body.onlyOrphans === 'true') && !live) {
        throw new CleanupSafetyError('活跃文件桶名录未配置，已停止清理，未删除任何文件');
      }
      const a = getAuth(res);
      const result = store.clean({
        olderThanDays: body.olderThanDays,
        dryRun: body.dryRun,
        liveBuckets: live,
        onlyOrphans: body.onlyOrphans,
        includeReferenced: body.includeReferenced,
        maxFiles: body.maxFiles,
        previewId: body.previewId,
      });
      if (!result.dryRun) {
        generation++;
        inflight.clear();
        scanCache.clear();
        if (cacheFile) saveScanCache(cacheFile, scanCache, { now: Date.now(), ttlMs: SCAN_CACHE_MS });
        log.info(
          `清理执行：${a?.username || '未知'}（${a?.role || '?'}）· 口径 ${body.onlyOrphans ? '无主桶专项' : `过期 ${result.olderThanDays} 天`}` +
            ` · 删除 ${result.deletedCount} 个 / 释放 ${Math.round(result.freedBytes / 1048576)}MB` +
            ` · 跳过 ${result.skipped.length} 个` +
            (body.includeReferenced ? ' · 含被引用文件' : ''),
        );
      }
      res.json(result);
    } catch (e) {
      if (e instanceof CleanupPreviewChangedError) {
        res.status(409).json({ error: e.message, code: 'CLEANUP_PREVIEW_CHANGED' });
        return;
      }
      if (e instanceof CleanupSafetyError || (e as { code?: unknown } | null)?.code === 'CLEANUP_SNAPSHOT_UNAVAILABLE') {
        res.status(503).json({ error: (e as Error).message, code: 'CLEANUP_SNAPSHOT_UNAVAILABLE' });
        return;
      }
      next(e);
    }
  });

  // 预热：只走后台工作线程、绝不回落同步主线程（避免启动期阻塞事件循环导致界面点菜单无响应），失败只记日志。
  Object.assign(r, {
    warm: async (): Promise<void> => {
      try {
        await runScan(undefined, { allowMainThreadFallback: false });
      } catch (e) {
        log.warn('清理扫描预热失败（不影响面板手动扫描）：' + (e as Error).message);
      }
    },
  });
  return r as CleanupRouter;
}
