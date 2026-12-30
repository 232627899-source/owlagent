import { apiPost } from './client';

/**
 * 一键重启后端（仅管理员）：先等在跑的任务做到检查点，再退出交监督器按新代码拉起，约 15~25 秒。
 * 与对话页「重启后端让改动生效」那颗按钮是同一个接口；这里给设置页用——页面是新版、后端还是旧版时，就地重启。
 */
export function requestBackendRestart() {
  return apiPost<{ ok?: boolean; note?: string; error?: string }>('/api/chat/system/restart-backend', {});
}
