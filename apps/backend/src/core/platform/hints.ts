/**
 * 提示文案里随系统变的那几处（2026-12-23 跨平台版）：示例路径、怎么重启、怎么手动打开。Windows 的说法与改动前逐字相同。
 * 讲的是**后端所在的这台机器**：云端部署时和用户眼前的电脑不是一回事，前端要用就向后端取，别按浏览器所在的系统猜。
 */
export interface PlatformHints {
  /** 备份目录的示例写法。 */
  backupDirExample: string;
  /** 三维动画工作目录的示例写法。 */
  animationDirExample: string;
  /** 怎么手动重启一次（接在「仍无进展：」之后的一句）。 */
  restart: string;
  /** 界面上点「重启后端」、但拉起后端的脚本不在时怎么说。 */
  restartScriptMissing: string;
  /** 关机重启后要人做什么它才会回来（接在「要有人手动」之后）。 */
  startByHand: string;
}

export function platformHints(platform: NodeJS.Platform = process.platform): PlatformHints {
  if (platform === 'win32') {
    return {
      backupDirExample: 'D:\\OwlAgent备份',
      animationDirExample: 'D:\\三维动画',
      restart: '双击「停止 OwlAgent.cmd」，再双击「启动 OwlAgent.cmd」重启一次',
      restartScriptMissing: '没找到启动/停止脚本（停止.cmd / 启动.cmd）——这套环境不支持一键重启，请手动重启',
      startByHand: '双击「启动 OwlAgent」',
    };
  }
  // 少的是拉起后端的脚本，这时再叫人执行 restart 会先停掉、又启动不了，所以先说把程序补齐。
  if (platform === 'darwin') {
    return {
      backupDirExample: '/Users/你的用户名/Documents/OwlAgent备份',
      animationDirExample: '/Users/你的用户名/Movies/三维动画',
      restart: '退出 OwlAgent，再重新打开一次',
      restartScriptMissing: 'OwlAgent 的程序文件不完整，或者程序被挪了位置，这里不能一键重启。请退出 OwlAgent，再从「应用程序」里重新打开；还是不行就重新安装，数据会保留。',
      startByHand: '把 OwlAgent 打开',
    };
  }
  return {
    backupDirExample: '/home/你的用户名/OwlAgent备份',
    animationDirExample: '/home/你的用户名/视频/三维动画',
    restart: '在安装目录里执行 ./owlagent.sh restart 重启一次',
    restartScriptMissing: 'OwlAgent 的程序文件不完整，或者安装目录被挪了位置，这里不能一键重启。请先用安装包把程序补齐，再在安装目录里执行 ./owlagent.sh restart。数据不受影响。',
    startByHand: '把 OwlAgent 启动起来',
  };
}
