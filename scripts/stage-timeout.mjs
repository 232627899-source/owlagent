// verify 每一关的时限（2026-09-15 优化盘点·第一批）：某一关卡住时当场判红、并收拾它留下的整棵进程树——
//   此前一关卡住也会「慢慢跑绿」（留档实测：性能基线关跑过 37 分钟照记通过），或者一直挂着把后面几关一起拖垮。
//   时限按历次通过的真实耗时留足余量（都在历史最大值的 2 倍以上），**只抓卡死、不抓慢**，不改任何一关的判据。
//   托管机慢得多：OWL_VERIFY_TIMEOUT_SCALE 整体放大（远端 CI 设 6）；OWL_VERIFY_STAGE_TIMEOUT=0 整体关闭（排障逃生口）。
import { spawnSync } from 'node:child_process';

const MINUTE = 60_000;

/** 关名 → 时限（分钟）。按顺序匹配，第一个命中的算数；认不出的关一律 DEFAULT_LIMIT_MIN 兜底。 */
export const STAGE_LIMITS = [
  [/e2e 并行门禁/, 150],
  [/性能基线/, 75],
  [/后端全量套件|覆盖率门禁|后端回归|后端单元|安全专属/, 60],
  [/^引擎$/, 60],
  [/故障注入/, 30],
  [/构建/, 20],
  [/遗留独立检查|类型检查|启动链断言|客户交接冒烟/, 20],
  [/前端/, 15],
  [/清单|源码门禁|文本闸|合并读家族|引擎静态检查|引擎编译检查/, 10],
];
export const DEFAULT_LIMIT_MIN = 60;

/** 这一关的时限（毫秒）；0＝不设时限。 */
export function stageTimeoutMs(label, env = process.env) {
  if (String(env.OWL_VERIFY_STAGE_TIMEOUT ?? '').trim() === '0') return 0;
  const scale = Number(env.OWL_VERIFY_TIMEOUT_SCALE);
  const k = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const hit = STAGE_LIMITS.find(([re]) => re.test(String(label || '')));
  return Math.round((hit ? hit[1] : DEFAULT_LIMIT_MIN) * k * MINUTE);
}

/**
 * 一关超时后收拾它留下的进程树。spawnSync 到点只结束**直接子进程**（Windows 上经 shell 起的是外壳 cmd.exe），
 * 真干活的孙子进程（node 测试进程、python、浏览器）会留成孤儿，继续占着端口和 CPU，把后面几关一起拖垮。
 * 只收「父进程链通到这一关的根进程、且创建时刻不早于这一关开跑」的后代——pid 被系统回收给了别人的进程不会误伤。
 * 返回结束掉的进程数；尽力而为：出错返回 -1，绝不抛（收拾现场失败不许改变「这一关超时＝红」的结论）。
 * 非 Windows 返回 0（孤儿会被系统收养、按父进程号已找不到；本产品与远端 CI 都跑在 Windows 上）。
 */
export function killStageTree(rootPid, sinceMs, run = spawnSync) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 0) return 0;
  if (process.platform !== 'win32') return 0;
  try {
    const sinceIso = new Date(Number(sinceMs) - 2000).toISOString();
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      `$since=[datetime]::Parse('${sinceIso}').ToUniversalTime()`,
      '$all=@(Get-CimInstance Win32_Process)',
      `$queue=New-Object System.Collections.Generic.Queue[int]; $queue.Enqueue(${pid})`,
      '$n=0',
      'while($queue.Count -gt 0){ $p=$queue.Dequeue(); foreach($c in $all){ if($c.ParentProcessId -eq $p -and $c.CreationDate -and $c.CreationDate.ToUniversalTime() -ge $since){ $queue.Enqueue([int]$c.ProcessId); Stop-Process -Id $c.ProcessId -Force; $n++ } } }',
      'Write-Output $n',
    ].join('; ');
    const r = run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    const n = parseInt(String(r.stdout || '').trim().split(/\s+/).pop() || '', 10);
    return Number.isFinite(n) ? n : -1;
  } catch {
    return -1;
  }
}
