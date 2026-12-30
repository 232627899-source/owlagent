import os from 'node:os';
import path from 'node:path';

/**
 * RPA 数据（流程库、录制、通知设置）放在哪：与引擎 cli_parser._rpa_root 同一口径——认 OWLAGENT_APP_DATA，没设就是主目录下的 .owlagent/app。
 * 不能换成 resolveAppDataRoot：便携模式直接启动后端时（程序根有 portable.flag、又没经启动器设环境变量），
 * 它指向程序目录里的 data/app，而引擎不看那里——停止旗落过去就等于没落，录制要干等到被强行结束。
 */
export function rpaDataRoot(): string {
  return process.env.OWLAGENT_APP_DATA || path.join(os.homedir(), '.owlagent', 'app');
}
