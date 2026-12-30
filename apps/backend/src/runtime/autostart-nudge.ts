/**
 * 「开机自启没打开」提醒（2026-09-20·用户真机）：
 * 9/20 凌晨 2:30 他关机、2:39 开机——OwlAgent **没有自己回来**，一直停到上午 10:35 有人手动拉起，
 * 中间 8 小时外部通道收不到消息、定时任务一次没跑，而**没有任何东西告诉他**。
 * 产品里本就有这道保险（设置 → 开机自启，注册看护计划任务），但默认关、也从不提醒——
 * 对每台桌面安装都一样：重启后悄悄不在了，等人发现。
 *
 * 口径（宁可不说，也不瞎说）：
 *  · 只在**桌面版**上提醒，三个系统都有开机自启（云端版是服务器、自有运维）；
 *  · 计划任务状态**未知（null）一律不提醒**——「没查成」绝不当「没装」；
 *  · 后端刚起来那几分钟不打扰（NUDGE_AFTER_MS），免得开机瞬间跳一条；
 *  · 用告警总线的 raise/clear：同一情况 24 小时内只触达一次（总线自带去重），打开自启后当场收回。
 */
import * as alerts from '../core/alerts.js';
import { platformHints } from '../core/platform/hints.js';

/** 后端起来多久之后才提醒（刚起那会儿别打扰）。 */
export const NUDGE_AFTER_MS = 10 * 60_000;
/** 告警键（同一台机器只有这一条）。 */
export const AUTOSTART_NUDGE_KEY = 'autostart-off';

export interface AutostartNudgeInput {
  /** process.platform */
  platform: string;
  /** 云端公开模式＝服务器，不提醒 */
  publicMode: boolean;
  /** 看护计划任务在不在：true 在 / false 确实没有 / null 没查成（未知） */
  taskRegistered: boolean | null;
  /** 后端已经起来多久（毫秒） */
  uptimeMs: number;
}

/** 该不该提醒（纯判断·好测）。 */
export function shouldNudgeAutostart(i: AutostartNudgeInput): boolean {
  if (!['win32', 'darwin', 'linux'].includes(i.platform)) return false;
  if (i.publicMode) return false;
  if (i.taskRegistered !== false) return false; // true＝已装；null＝未知，两者都不吭声
  return i.uptimeMs >= NUDGE_AFTER_MS;
}

/** 提醒正文（写给不看代码的人：说清会怎样、怎么办）。 */
export function autostartNudgeText(platform: NodeJS.Platform = process.platform): string {
  return `这台电脑关机或重启后，OwlAgent 不会自己回来——要有人手动${platformHints(platform).startByHand}才行。`
    + '它停着的时候，微信 / 企业微信 / 钉钉 / 飞书的消息收不到，定时任务也不会跑，而且不会有任何提示。'
    + '建议到「设置 → 开机自启」里打开一次：以后开机自动回来，万一进程意外消失也会被拉回来。';
}

/**
 * 巡检一次：该提醒就提醒、已装好就把提醒收回。
 * 依赖可注入（测试用）；raise/clear 失败绝不抛——提醒是锦上添花，绝不影响后端本职。
 */
export function checkAutostartNudge(
  i: AutostartNudgeInput,
  deps?: { raise?: typeof alerts.raise; clear?: typeof alerts.clear },
): 'raised' | 'cleared' | 'skip' {
  const raise = deps?.raise ?? alerts.raise;
  const clear = deps?.clear ?? alerts.clear;
  try {
    if (shouldNudgeAutostart(i)) {
      raise(AUTOSTART_NUDGE_KEY, 'warn', autostartNudgeText(i.platform as NodeJS.Platform), { fp: 'autostart-off' });
      return 'raised';
    }
    // 已经装上了才收回；未知（null）时原样留着上次的判断，绝不因为一次没查成就把提醒抹掉
    if (i.taskRegistered === true) {
      clear(AUTOSTART_NUDGE_KEY);
      return 'cleared';
    }
    return 'skip';
  } catch {
    return 'skip';
  }
}
