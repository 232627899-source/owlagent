/**
 * ★T11 · 上一次异常退出的记录（<数据根>/diagnostics/last-exit.json 由 scripts/supervisor.mjs 写）。
 *
 * 为什么单独成一个模块：读的一侧（/api/health）与确认的一侧（POST /api/chat/system/last-exit/ack）
 * 分处 server/bootstrap.ts 与 chat/system-routes.ts 两头，同一份进程内缓存只能有一处真源，
 * 放在任何一头都会把两个模块互相绑死（循环依赖）。
 *
 * 口径（刻意不做「读一次即已读」）：只要还没人**显式确认**，/api/health 就一直带着它——
 * 否则监督器、启动页、前端守望任一探针先探一次就把它「消费」掉了，用户永远看不见。
 * 用户点过「知道了」才落 seenAt 到盘（换个浏览器、刷新都不再重复弹）。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface LastAbnormalExit {
  /** 退出码（70 致命 / 71 一键重启 / 78 配置错 / 86 看门狗 / 3221226505 快速失败 / 其它） */
  code: number;
  /** 退出时刻（毫秒） */
  at: number;
  /** 档位（fatal / restart / fatal-config / loop-stall / fail-fast / abnormal-exit） */
  kind?: string;
  /** 人话档位（「致命异常」这类），与目录名共用同一把尺 */
  label?: string;
  /** 取证目录绝对路径——是磁盘结构，只对本机/管理员出 */
  dir?: string;
  /** 上次存活秒数 */
  ranSec?: number;
}

let cache: LastAbnormalExit | null = null;

const fileOf = (appDataRoot: string): string => path.join(appDataRoot, 'diagnostics', 'last-exit.json');

/**
 * 启动时读一次进内存：code 非 0 且**尚未确认**（没有 seenAt）才留着。
 * 文件不在 / 读不动 / 形状不对一律当「上次是干净退出」，绝不因为一份坏文件挡住启动。
 */
export function loadLastAbnormalExit(appDataRoot: string): LastAbnormalExit | null {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(appDataRoot), 'utf8')) as Record<string, unknown>;
    // 旧版监督器把「被信号结束」记成 code:null，而 Number(null) 是 0——会被当成干净退出、提示就丢了。
    const code = j?.code === null && typeof j?.kind === 'string' ? -1 : Number(j?.code);
    if (!Number.isFinite(code) || code === 0 || j?.seenAt) {
      cache = null;
      return null;
    }
    cache = {
      code,
      at: Number(j.at) || 0,
      ...(typeof j.kind === 'string' ? { kind: j.kind } : {}),
      ...(typeof j.label === 'string' ? { label: j.label } : {}),
      ...(typeof j.dir === 'string' ? { dir: j.dir } : {}),
      ...(Number.isFinite(Number(j.ranSec)) ? { ranSec: Number(j.ranSec) } : {}),
    };
    return cache;
  } catch {
    cache = null;
    return null;
  }
}

/** 当前还该不该报（确认过就返回 null）。 */
export function lastAbnormalExit(): LastAbnormalExit | null {
  return cache;
}

/** 用户点了「知道了」：落 seenAt 到盘（刷新/换浏览器都不再弹）+ 清进程内缓存。写不进盘也照样清缓存。 */
export function ackLastAbnormalExit(appDataRoot: string): void {
  try {
    const f = fileOf(appDataRoot);
    const j = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(f, JSON.stringify({ ...j, seenAt: Date.now() }), 'utf8');
  } catch {
    /* 没有这份文件＝没什么好确认的；写不进去也不该让用户点不动「知道了」 */
  }
  cache = null;
}
