import fs from 'node:fs';
import path from 'node:path';
import { resolveAppDataRoot } from '../config/paths.js';
import { createLogger } from './logger.js';

const log = createLogger('operate-stop');

/**
 * 「操作电脑」急停旗·**按轮**通道（T114·2026-09-05）——一处真源，对话停止与 RPA 急停都用它，绝不各写一份。
 *
 * 为什么按轮而不是复用全局旗：引擎的全局旗 `<数据根>/operate_stop.flag` 一个数据根只有一份、**全用户共享**。
 * 云端多客户场景里，用户 A 点一次「停止生成」就落全局旗 → 用户 B 正在跑的 operate 循环下一步 `is_stopped()`
 * 为真 → B 的活被 A 停掉。那是新引进的跨租户 DoS，属安全红线下调。按轮旗 `operate_stop.<作业号>.flag`
 * 只对**那一轮**为真，覆盖面只增不减：全局旗仍是「哪个程序点停止都停得住」的既有通道，一个字没动，
 * 也仍然只由 csafety.reset_stop（人工松刹车）清。
 *
 * 谁写谁删：后端落的按轮旗由后端在本轮收尾时 clearOperateStopFlag 清掉，引擎侧的 begin_round **绝不碰旗文件**。
 */

/** 作业号 → 旗文件名安全段（只留 [A-Za-z0-9_-]、截 80 字；与引擎 csafety._round_flag_path 同一把尺）。 */
function safeSeg(jobId: string): string {
  return String(jobId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
}

/** 该作业的按轮急停旗路径；作业号不含任何安全字符 → '' （＝本路不可用，绝不拼出穿越路径）。 */
export function operateStopFlagPath(jobId: string): string {
  const seg = safeSeg(jobId);
  if (!seg) return '';
  return path.join(resolveAppDataRoot(), `operate_stop.${seg}.flag`);
}

/**
 * 升起本轮急停旗（内容＝给人话的停止原因，引擎 `_flag_reason` 会原样读出来回报用户）。
 * 返回是否真落盘——保命动作，失败时如实回 false（调用方照旧 kill，绝不因落旗失败就不停）。
 */
export function raiseOperateStopFlag(jobId: string, reason: string): boolean {
  const p = operateStopFlagPath(jobId);
  if (!p) return false;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, (reason || '用户点了停止，已立刻收手。').trim(), 'utf8');
    return true;
  } catch (e) {
    log.warn('落急停旗失败（照旧终止进程，不影响停止本身）：' + (e as Error).message);
    return false;
  }
}

/** 清掉本轮的按轮旗（谁写谁删·幂等；文件不在/删不掉都静默——它只对这一轮为真，留着也误伤不到别人）。 */
export function clearOperateStopFlag(jobId: string): void {
  const p = operateStopFlagPath(jobId);
  if (!p) return;
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* 删不掉也无妨：按轮旗只对这一轮为真，下一轮的作业号不同、绝不误伤 */
  }
}
