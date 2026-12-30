/**
 * ★T110 · 「盘上数据被外部整份换掉」之后的统一收口（唯一真源）。
 *
 * 两件事都在这里，因为它们本就是同一件事的两半：
 *  ① 失效登记册 invalidateAllStores()：一键恢复 / 交接包导入落位后，把所有**持内存态**的组件刷一遍，
 *     让运行中的进程立刻读到新数据——回执从此可以诚实地说「无需重启」。
 *  ② 恢复期旗标：落位那一瞬间（rename 逐个替换核心 JSON）盘上是半新半旧的，这个窗口里进来的 HTTP 写请求
 *     写下去也是白写，一律 409 请其稍后再试。
 *
 * ★铁律 0 三条守则（改这里之前先读）：
 *  · 旗标**只罩落位段**（applyZipToDirectory 的第二段 rename），不罩接包/快照/解包——那三段加起来能有二十分钟，
 *    全罩住＝点一次恢复二十分钟存不进东西，「本来能做到的事」变成「做不到 + 一句提示」。
 *  · 旗标只挡 **HTTP 写请求**（中间件层），绝不进 store.save()——非 HTTP 写者（定时任务执行器 / 通道回复 /
 *    对话作业权威落库）在 save 里被拒，等于把模型已经算完的一整轮回复凭空丢掉，比 409 严重得多。
 *  · invalidateAllStores **绝不吞失败**：哪件没刷成如实返回，回执据此说「重启一次即可完全生效」，绝不假报热加载成功。
 */
import type { Request, Response, NextFunction } from 'express';
import { createLogger } from '../core/logger.js';

const log = createLogger('hot-reload');

export interface Invalidator {
  /** 人话名字，进回执与日志（如「知识库」「知识库向量索引」）。 */
  name: string;
  /** 刷一遍（返回值不看，Promise 会被 await 上）。抛错＝这件没刷成，由 invalidateAllStores 如实收集，绝不连累其余。
   *  replaced＝数据已经整批换成另一份（一键恢复），手上没写完的旧内容不能再写。 */
  run: (replaced: boolean) => unknown;
}

/** 按工作区键逐个刷的登记项（交接包导入用：只动导进来的那几个键，其它客户的索引一字不碰）。 */
export interface KeyReloader {
  name: string;
  run: (workspaceKey: string) => unknown;
  /** 这件其实与键无关（一次就把全部键都覆盖到，如影子事实层的全库回填）：一批只跑一次，
   *  别按键数重复全量扫（8 个角色键就扫 8 遍整个知识库，纯白干）。仍传第一个键进去备用。 */
  oncePerBatch?: boolean;
}

const registry: Invalidator[] = [];
const keyReloaders: KeyReloader[] = [];

/**
 * 登记一件「持内存态、需要在盘上数据被换掉后刷新」的组件（bootstrap 装配时调）。
 * 同名重复登记以最后一次为准（热重载 / 测试重建实例时不会越堆越多）。
 */
export function registerInvalidator(inv: Invalidator): void {
  const i = registry.findIndex((x) => x.name === inv.name);
  if (i >= 0) registry[i] = inv;
  else registry.push(inv);
}

/** 登记一件「按工作区键刷」的组件（同名以最后一次为准，口径与 registerInvalidator 一致）。 */
export function registerKeyReloader(r: KeyReloader): void {
  const i = keyReloaders.findIndex((x) => x.name === r.name);
  if (i >= 0) keyReloaders[i] = r;
  else keyReloaders.push(r);
}

/** 只给测试用：清空两本登记册（业务代码不调）。 */
export function _resetInvalidatorsForTest(): void {
  registry.length = 0;
  keyReloaders.length = 0;
}

export interface InvalidateResult {
  /** 刷成功的组件名。 */
  ran: string[];
  /** 没刷成的组件名 + 原话。非空＝热加载不完整，回执必须如实说。 */
  failed: Array<{ name: string; error: string }>;
}

/**
 * 依次刷新全部已登记组件。**逐件容错**：一件失败不连累其余，全部结果如实返回。
 * 调用方据 failed.length === 0 决定回执是「已热加载·无需重启」还是「…请重启一次程序」。
 */
export async function invalidateAllStores(reason: string, replaced = false): Promise<InvalidateResult> {
  const out: InvalidateResult = { ran: [], failed: [] };
  for (const inv of registry) {
    try {
      await inv.run(replaced);
      out.ran.push(inv.name);
    } catch (e) {
      out.failed.push({ name: inv.name, error: (e as Error).message || String(e) });
    }
  }
  if (out.failed.length) {
    log.warn(`热加载（${reason}）：${out.ran.length} 件已刷新，${out.failed.map((f) => `${f.name}「${f.error}」`).join('；')} 未刷成`);
  } else {
    log.info(`热加载（${reason}）：${out.ran.length} 件全部刷新完成，无需重启`);
  }
  return out;
}

/**
 * 按工作区键逐个热重载（交接包导入落位后用）。**逐件容错**：某个键刷失败照旧把其余键刷完，
 * 最后把失败原话汇总抛出——调用方据此把 hotLoaded 记 false 并带上原话，绝不假报成功。
 */
export async function hotReloadWorkspaces(keys: string[]): Promise<void> {
  const errs: string[] = [];
  for (const r of keyReloaders) {
    const targets = r.oncePerBatch ? keys.slice(0, 1) : keys;
    for (const k of targets) {
      try {
        await r.run(k);
      } catch (e) {
        errs.push(`${r.name}(${k})：${(e as Error).message || String(e)}`);
      }
    }
  }
  if (errs.length) throw new Error(errs.join('；'));
}

// ──────────────────── 恢复期旗标 ────────────────────

let restoreDepth = 0; // 计数而非布尔：重入/并发也不会被内层的 end 提前清掉

/** 进入「落位中」窗口（只在 rename 落位段调，绝不从请求一进来就调）。 */
export function beginRestore(): void {
  restoreDepth++;
}

/** 离开「落位中」窗口。必须放在 finally 里——失败路径同样要清，绝不把系统卡在只读态。 */
export function endRestore(): void {
  if (restoreDepth > 0) restoreDepth--;
}

export function isRestoreInProgress(): boolean {
  return restoreDepth > 0;
}

/** 409 回执的统一文案（后端唯一一处，前端照抄也照这句）。 */
export const RESTORE_BUSY_TEXT = '正在一键恢复数据（这一步只有几秒），为免刚写的内容被恢复包盖掉，先不落库——请稍后再试一次';

/**
 * Express 中间件：落位窗口内**只拦写请求**（非 GET/HEAD/OPTIONS），读一律放行（面板照常能看）。
 * 挂在知识库 / 记忆 / 技能 / 对话四个路由上（bootstrap）。
 */
export function restoreGate(req: Request, res: Response, next: NextFunction): void {
  const m = (req.method || 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') {
    next();
    return;
  }
  if (!isRestoreInProgress()) {
    next();
    return;
  }
  res.status(409).json({ error: RESTORE_BUSY_TEXT, code: 'restore-in-progress' });
}
