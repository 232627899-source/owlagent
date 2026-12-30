import { ui as uiText } from '../i18n/ui.js';
// 开机自启的状态怎么读、怎么说。文案跟着运行 OwlAgent 的那台电脑走，不跟浏览器走。
import { hostTextFor, type HostOs } from './platform';

/** GET / PUT /api/chat/system/autostart 的回包。 */
export interface AutostartReply {
  ok?: boolean;
  supported?: boolean;
  /** null 只表示没查成，这时 taskError 里有原因。 */
  on?: boolean | null;
  task?: boolean;
  taskError?: string;
  /** macOS / Linux 用的是哪种办法。Windows 没有这一项，查询出错时也可能没有。 */
  mechanism?: string;
  /** 给用户的提醒，例如「要等登录后才会启动」。 */
  note?: string;
  /** 自启是另一份 OwlAgent 开的，这里是那一份的位置。这时 on 为 false。 */
  foreign?: string;
}
export interface AutostartState {
  on: boolean;
  unknown: boolean;
  supported: boolean;
  task: boolean;
  taskError?: string;
  mechanism?: string;
  note?: string;
  foreign?: string;
}

/** 读查询结果。回包不完整时返回 null。没查成绝不当成「没开启」。 */
export function readAutostart(r: AutostartReply): AutostartState | null {
  if (r.ok !== true || typeof r.supported !== 'boolean' || (typeof r.on !== 'boolean' && r.on !== null)) return null;
  return {
    on: r.on === true,
    unknown: r.on === null,
    supported: r.supported,
    task: !!r.task,
    taskError: r.taskError,
    mechanism: r.mechanism,
    note: r.note,
    foreign: r.foreign,
  };
}

/** 点过「开启」或「关闭」后的新状态。回包不完整时返回 null。 */
export function switchedAutostart(a: AutostartState, r: AutostartReply | null | undefined): AutostartState | null {
  if (!r?.ok || typeof r.on !== 'boolean') return null;
  return {
    ...a, on: r.on, unknown: false, task: !!r.task, taskError: r.taskError,
    note: r.note, foreign: r.foreign, mechanism: r.mechanism ?? a.mechanism,
  };
}

/** 「开启」能不能点。另一份 OwlAgent 开着自启时，在这一份里开启必定失败。 */
export function canEnableAutostart(a: AutostartState): boolean {
  return a.supported && !a.foreign;
}

/** 「开启」「关闭」点下去要不要发请求。已经是那个状态就不用发；没查成时两个都能点。 */
export function canSwitchAutostart(a: AutostartState, on: boolean): boolean {
  return (on ? canEnableAutostart(a) : a.supported) && (a.unknown || a.on !== on);
}

/** 设置页显示的标题和说明。host 是服务所在电脑的叫法，取 deviceAccess 的 serviceHost。 */
export function autostartText(a: AutostartState, os: HostOs | '', host: string): { title: string; hint: string } {
  const title = !a.mechanism ? hostTextFor(os).autostart
    : a.mechanism === 'launchd' ? uiText('登录 Mac 时自动启动')
    : a.mechanism === 'desktop' ? uiText('登录桌面时自动启动') : uiText('开机自动启动');
  return { title, hint: hintOf(a, os, host) };
}

function hintOf(a: AutostartState, os: HostOs | '', host: string): string {
  const reason = a.taskError?.trim().replace(/[。.]+$/, '');
  if (!a.supported) return reason ? uiText('不能设置开机自启：{0}。', [reason]) : uiText('当前系统不支持开机自启。');
  if (a.unknown) return uiText('没查到状态：{0}。仍可点「开启」或「关闭」重新设置。', [reason || '原因不明']);
  if (a.foreign) {
    const hint = uiText('开机自启是另一份 OwlAgent（{0}）开的，这一份没有开启。要关闭或换成这一份，请先到那一份里关闭。', [a.foreign]);
    // 那一份可能已经坏了，打不开；这时「开启」又点不了，得给一条自己动手的路
    if (a.mechanism || os !== 'win32') return hint;
    return uiText('{0}那一份打不开的话，可以在{1}上按 Win+R，输入 shell:startup，删掉里面的 OwlAgent.cmd，再重新打开设置。', [hint, host]);
  }
  if (!a.mechanism && os === 'win32') {
    if (!a.on) return uiText('开启后，登录{0}的 Windows 账号时会自动运行 OwlAgent。', [host]);
    return a.task ? uiText('已开启。计划任务每5分钟检查一次运行状态。') : uiText('已开启登录启动。计划任务未注册，无法定时检查运行状态。');
  }
  if (a.note) return a.note;
  if (a.on) return uiText('已开启。手动停止后不会自动恢复，需要重新启动一次。');
  if (a.mechanism === 'launchd') return uiText('开启后，登录这台 Mac 时会在后台运行 OwlAgent。');
  if (a.mechanism === 'desktop') return uiText('开启后，登录桌面时会在后台运行 OwlAgent。');
  return a.mechanism ? uiText('开启后，这台电脑开机时会在后台运行 OwlAgent。') : uiText('开启后，登录{0}时会在后台运行 OwlAgent。', [host]);
}
