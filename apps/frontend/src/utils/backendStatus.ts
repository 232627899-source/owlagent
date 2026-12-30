import { ui as uiText } from '../i18n/ui.js';
import { hostTextFor, type HostOs } from './platform.js';

/** 断线横幅的文案：按看到它的人能做什么来写。云端用户够不着服务器上的文件，不让他去双击启动器。 */
export function backendDownText(who: { os: HostOs | ''; local: boolean; admin: boolean }): string {
  if (who.local) return uiText('后端连接中断，正在自动重试…若长时间不恢复，') + hostTextFor(who.os).restart;
  return uiText('与 OwlAgent 服务器的连接中断，正在自动重试…若长时间不恢复，') +
    (who.admin ? uiText('请先检查网络，再到服务器上重新启动 OwlAgent。') : uiText('请先检查网络，再联系管理员。'));
}
