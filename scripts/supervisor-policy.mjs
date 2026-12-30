// OwlAgent 监督器重启策略（T97·2026-09-05）
// 纯函数、零 IO、零副作用——供 scripts/supervisor.mjs 与单测共用**同一把尺**：
// 判据从主循环里搬出来，才能对「86 卡死立刻拉起 / 78 配置错不再无限重拉 / 其余按退避」逐条钉死。
// 搬家原则：退避公式**一字不改**（`ran < 60 ? min(backoff*2,30) : 2`）；
// 归档判据 T11 起收紧：只要不是干净退出就取证——「14 天内每次 exit≠0 都有对应取证目录」得靠它，
// 而「一键重启(71) 别当告警去打扰人」由新增的 notify 位分开管（取证照留、噪声不增）。

/** 原生层崩溃：Windows 是 0xC0000409，macOS / Linux 是这几个信号（收不到退出码，code 为 null）。 */
const NATIVE_CRASH_SIGNALS = new Set(['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL', 'SIGTRAP', 'SIGFPE']);
export const isNativeCrash = (code, signal) => code === 3221226505 || (code === null && NATIVE_CRASH_SIGNALS.has(String(signal || '')));

/**
 * 这一轮后端退出之后怎么办。
 *
 * @param {{ code: number|null, ran: number, stall?: boolean, prevBackoff?: number, prevImmediateCrash?: number }} args
 *   code        子进程退出码（被信号杀掉时可能是 null）
 *   ran         本次存活秒数
 *   stall       事件循环卡死旗标（<数据根>/loop-stall.flag 握手为准）
 *   prevBackoff 上一轮的退避秒数
 *   prevImmediateCrash 此前**连续** fail-fast 瞬崩次数（每次存活 <5 秒即死）——主循环在内存里记
 *   signal      macOS / Linux 上结束子进程的信号名（正常退出为 null）
 * @returns {{ archive: boolean, archiveKind: string|null, notify: boolean, respawn: boolean, delaySec: number, note: string }}
 *   archive 要不要建取证目录 / archiveKind 档位（目录名与现场首行共用）/
 *   notify  要不要顺带排一条告警给用户看（T11：一键重启是用户自己按的，留证不告警）
 */
export function decideRespawn({ code, ran, stall = false, prevBackoff = 2, prevImmediateCrash = 0, signal = null }) {
  // ① 事件循环卡死：**认旗标、不认退出码**——工作线程在 Windows 上只能 TerminateProcess 强杀，
  //    退出码恒为 1，与「一键重启」撞码；旗标是硬段唯一可靠的凭据。取证已在进程内落好，立刻拉起、绝不退避。
  if (stall) {
    return {
      archive: true,
      archiveKind: 'loop-stall',
      notify: true,
      respawn: true,
      delaySec: 0,
      note: '事件循环卡死已取证，立刻拉起新进程（不退避）',
    };
  }
  // ② 配置错（78）：重启也治不好，无限重拉只会每 2~30 秒刷一轮日志。归档现场后停手，等人改配置。
  if (code === 78) {
    return {
      archive: true,
      archiveKind: 'fatal-config',
      notify: true,
      respawn: false,
      delaySec: 0,
      note: '配置错误退出（78）：重启也治不好，已归档现场并停止自动重拉——请按 现场.md 的原因改配置后手动启动',
    };
  }
  // ②b fail-fast 二连瞬崩（2026-09-13·X-02 崩溃专项收口）：同签名连死两次、每次存活不足 5 秒——
  //    拉起来还是同一个死法（9/07 两次「外部终止→respawn 0 秒即死」实证：那是系统在下线/原生依赖坏了，
  //    硬拉没意义还每 30 秒刷一轮崩溃现场目录）。照配置错(78) 的先例：重启治不好的就停手，留好现场与手动路。
  //    铁律 0 自查：停拉只在「瞬崩二连、拉了也白拉」时触发，现场.md 写明手动启动路——不削弱有效自愈，只掐无效自杀循环。
  if (isNativeCrash(code, signal) && ran < 5 && prevImmediateCrash >= 1) {
    return {
      archive: true,
      archiveKind: 'fail-fast',
      notify: true,
      respawn: false,
      delaySec: 0,
      note: 'fail-fast 二连瞬崩（每次存活不足 5 秒）：重启治不好这类毛病，已停止自动重拉——'
        + '很可能是系统正在关机/注销、或原生依赖损坏；请按 现场.md 确认环境后手动启动',
    };
  }
  // ②c 系统关机 / 注销把后端结束掉（0x40010004 DBG_TERMINATE_PROCESS·2026-09-24 自检 R01）：真机 6 次全部与系统日志
  //    「开始关机」同一秒——这不是后端自己的毛病。取证照留（事后照样查得出），但不当「异常退出」告警；隔 15 秒再拉
  //    （真在关机的话监督器自己也会被收走；只是关了个控制台窗口之类，15 秒后照常拉起，自愈能力一点不少）。
  if (code === 1073807364) {
    return {
      archive: true,
      archiveKind: 'system-shutdown',
      notify: false,
      respawn: true,
      delaySec: 15,
      note: '系统关机 / 注销结束了后端（不是后端自己的毛病）：已留证、不告警，15 秒后再拉起',
    };
  }
  // ②d 启动环境暂不可用（0xC0000142 DLL 初始化失败、活不到 5 秒）：真机 4 次全是关机途中监督器重拉、会话正在拆除。
  //    取证照留、不告警；退避从 30 秒起逐次翻倍、封顶 5 分钟（真是环境坏了也不会每几秒刷一个现场目录）。
  if (code === 3221225794 && ran < 5) {
    return {
      archive: true,
      archiveKind: 'env-unavailable',
      notify: false,
      respawn: true,
      delaySec: Math.min(Math.max(prevBackoff * 2, 30), 300),
      note: '启动环境暂不可用（多半是关机 / 注销途中重拉）：已留证、不告警，稍后再试',
    };
  }
  // ③ 其余（T11 收紧）：**只要不是干净退出（0）就取证**——一键重启(71) 与来路不明的 1 也建现场目录，
  //    「14 天内每次 exit≠0 都有对应取证目录」才做得到（旧判据把 1 也当成干净退出，这两档整整漏掉）。
  const archive = code !== 0;
  const archiveKind = !archive ? null
    : code === 70 ? 'fatal'
      : code === 71 ? 'restart'
        : isNativeCrash(code, signal) ? 'fail-fast'
          : 'abnormal-exit';
  // notify：一键重启是**用户自己按的**——取证要留（事后照样查得出那次重启前后发生了什么），
  //   但绝不当成「异常退出」告警去打扰人，否则重启一次收一条警报，告警可信度当场崩塌。
  const notify = archive && archiveKind !== 'restart';
  // 退避公式一字不改（与 vbs 同口径：短命快崩→退避翻倍；长跑后死→立即重启）
  const delaySec = ran < 60 ? Math.min(prevBackoff * 2, 30) : 2;
  return { archive, archiveKind, notify, respawn: true, delaySec, note: '' };
}


// 文件可以是空的（特别是 portable.flag），目录、失效的链接和无权查询的路径都不算。
// 运行时传 stat。只传 exists 的虚拟文件清单沿用“在清单里就是文件”的约定。
function layoutFile({ stat, exists }, file) {
  if (!stat) return exists(file);
  try { return stat(file, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; }
}

/** 启动器可以回退到系统 Node。随包 Node 丢了，数据位置和错误提示仍须按原安装识别。 */
export function installLayout(options) {
  const { root, platform, join, dirname, basename } = options;
  const installRoot = dirname(root);
  const win = platform === 'win32';
  const bundle = platform === 'darwin' && /\.app\/Contents\/Resources$/.test(installRoot);
  const node = win ? join(installRoot, 'runtime', 'node', 'node.exe') : join(installRoot, 'runtime', 'node', 'bin', 'node');
  const has = (name) => layoutFile(options, join(installRoot, name));
  const app = basename(root) === 'app';
  const runtime = app && layoutFile(options, node);
  const packaged = runtime || (app && (win ? has('启动 OwlAgent.cmd')
    : (bundle || (platform === 'linux' && has('owlagent.sh'))) && has('owlagent-version.json')));
  return { packaged, bundled: packaged && bundle, installRoot, node: runtime ? node : '' };
}

/**
 * 从程序根认出安装布局，给出缺省环境变量（文件系统查询由调用方提供）。
 *
 * 安装包布局是 <安装根>/app + <安装根>/runtime；仓库里没有同级 runtime。启动器、开机自启、后端一键拉起
 * 三条路都会起监督器，以前只有启动器带齐了变量——别的路起来的监督器会把数据根落到默认位置，
 * 用户看到的就是一个「像刚装好」的空系统。现在监督器自己认布局，哪条路起来都指向同一份数据。
 *
 * 只给**没设过**的变量补缺省；用户显式设过的一律不动。
 *  · Windows / Linux 安装包：数据在 <安装根>/data；
 *  · macOS 应用程序包（*.app/Contents/Resources）：数据放在 ~/.owlagent——应用程序包更新时整个换掉，数据不能放里面；
 *  · 仓库 / 开发：~/.owlagent；
 *  · 程序根里有 portable.flag（便携模式）：<程序根>/data，与后端 config/paths.ts 的口径一致。
 */
export function layoutEnv(options) {
  const { root, home, platform, env, exists, join } = options;
  const layout = installLayout(options);
  const { packaged, bundled, installRoot } = layout;
  const python = platform === 'win32' ? join(installRoot, 'runtime', 'python', 'python.exe') : join(installRoot, 'runtime', 'python', 'bin', 'python3');
  const portable = layoutFile(options, join(root, 'portable.flag'));
  const dataRoot = portable ? join(root, 'data') : packaged && !bundled ? join(installRoot, 'data') : join(home, '.owlagent');
  const defaults = {
    OWLAGENT_APP_DATA: join(dataRoot, 'app'),
    ...(packaged ? { OWLAGENT_HOME: root } : {}),
    ...(packaged || portable ? { OWLAGENT_AGENT_DATA: join(dataRoot, 'agent') } : {}),
    ...(packaged && exists(python) ? { OWLAGENT_PYTHON: python } : {}),
    ...(packaged && exists(join(root, 'apps', 'frontend', 'dist')) ? { OWLAGENT_FRONTEND_DIST: join(root, 'apps', 'frontend', 'dist') } : {}),
  };
  const missing = Object.fromEntries(Object.entries(defaults).filter(([key]) => !env[key]));
  return { ...layout, env: missing };
}

/**
 * macOS / Linux：从访达、开机自启等入口起来的进程，PATH 里只有系统目录，用户装的 ffmpeg、浏览器、python 全找不到。
 * 把常见安装位置补到**末尾**（只补存在且没列过的，绝不改动用户已有的先后顺序）。Windows 原样返回。
 */
export function posixPath({ current, home, platform, exists }) {
  if (platform === 'win32') return current;
  const parts = String(current || '').split(':').filter(Boolean);
  const extra = [
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []),
    '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    ...(home ? [`${home}/.local/bin`] : []),
    ...(platform === 'linux' ? ['/snap/bin'] : []),
  ];
  for (const dir of extra) if (!parts.includes(dir) && exists(dir)) parts.push(dir);
  return parts.join(':');
}

/** 关停请求只发到这个进程自己的回环监听端口。不能凭启动时的端口号给别的进程发令牌。 */
export function windowsLoopbackPorts(snapshot, pid, preferred) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  const listeners = new Map();
  for (const line of snapshot.split('\n')) {
    const match = /^\s*TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!match) continue;
    const port = Number(match[1]), owner = Number(match[2]);
    if (port < 1 || port > 65535) continue;
    listeners.set(port, listeners.has(port) && listeners.get(port) !== owner ? 0 : owner);
  }
  const ports = [];
  for (const [port, owner] of listeners) {
    if (owner !== pid) continue;
    if (port === preferred) ports.unshift(port);
    else ports.push(port);
  }
  return ports;
}

/** 首页和入口资源必须同时存在。启动前检查和后端自检页用同一份判据。 */
export function frontendFileProblem({ frontend, join, isFile, readText }) {
  const index = join(frontend, 'index.html');
  let html;
  try { html = isFile(index) ? readText(index, 'utf8') : ''; } catch { return '网页入口'; }
  if (!html.trim()) return '网页入口';
  // 升级中断可能只留下新版 HTML 和旧版脚本。只检查 Vite 首页引用的本地文件，不访问网络或页面指定的任意路径。
  for (const [tag] of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    if (/^<link\b/i.test(tag) && !/\srel\s*=\s*["'](?:stylesheet|modulepreload)["']/i.test(tag)) continue;
    const file = /\s(?:src|href)\s*=\s*["'](?:\.?\/)?assets\/([\w.-]+\.(?:m?js|css))(?:[?#][^"']*)?["']/i.exec(tag)?.[1];
    if (file && !isFile(join(frontend, 'assets', file))) return '网页脚本或样式';
  }
  return '';
}

/** 冷启动和重启前检查入口。纯后端进程可以不带网页，启动器要能把用户送进首页。 */
export function startFileProblem({ root, env, packaged, join, isFile, readText, backendOnly = false }) {
  const backend = join(root, 'apps', 'backend', 'dist');
  const frontend = env.OWLAGENT_FRONTEND_DIST || join(root, 'apps', 'frontend', 'dist');
  const source = (file) => {
    try { return isFile(file) ? readText(file, 'utf8') : ''; } catch { return ''; }
  };
  const check = () => {
    const entry = source(join(backend, 'index.js'));
    if (!entry.trim()) return '后端入口';
    // 只跟随实际声明的启动依赖，兼容旧版和不带网页的独立服务。这里不能把业务模块真正载入。
    if (/['"]\.\/runtime\/process-guard\.js['"]/.test(entry)) {
      const guard = source(join(backend, 'runtime', 'process-guard.js'));
      if (!guard.trim()) return '后端进程守卫';
      const supervisor = source(join(root, 'scripts', 'supervisor.mjs'));
      if (!supervisor.trim()) return '监督器入口';
      if (/['"](?:\.\.\/){4}scripts\/instance-lock\.mjs['"]/.test(guard)
        && !isFile(join(root, 'scripts', 'instance-lock.mjs'))) return '进程锁模块';
      for (const [, file] of supervisor.matchAll(/['"]\.\/(instance-lock|supervisor-forensics|supervisor-policy)\.mjs['"]/g)) {
        if (!isFile(join(root, 'scripts', file + '.mjs'))) return '监督器依赖';
      }
    }
    if (/['"]\.\/server\/bootstrap\.js['"]/.test(entry)) {
      const boot = source(join(backend, 'server', 'bootstrap.js'));
      if (!boot.trim()) return '后端启动模块';
      for (const [, file] of boot.matchAll(/['"]\.\/(route-start\.js|business-services\.js)['"]/g)) {
        if (!isFile(join(backend, 'server', file))) return '后端启动模块';
      }
    }
    if (backendOnly) return '';
    return frontendFileProblem({ frontend, join, isFile, readText });
  };
  const missing = check();
  if (!missing) return '';
  return packaged ? `程序文件不完整，缺少${missing}。请重新安装 OwlAgent。`
    : `缺少${missing}。请在源码目录先运行 npm ci，再运行 npm run build，编译完成后重新启动。`;
}

/**
 * 「已停止自动重拉」的记号还作不作数（纯函数）。
 *
 * 监督器判定重启治不好（配置错、原生层二连崩）后会退出；可外面还有两个会把它拉回来的：
 * 看护的看护（nanny）和每 5 分钟一次的计划任务。没有这个记号，它们几十秒后就把监督器又拉起来，
 * 现场目录和告警越堆越多，而告警写的却是「已停止自动重拉」。
 * 只拦**自动**拉起；用户双击启动、点一键拉起一律放行。重启过电脑也放行——环境可能已经好了。
 *
 * 按原因分两档：配置错（fatal-config）不改配置就好不了，一直拦着；原生层二连崩（fail-fast）常常只是关机途中的瞬间，
 * 过半小时就放行一次，还是连崩的话监督器会重新写记号，等于隔半小时试一次。只靠「重启过电脑」不够：
 * Windows 的快速启动下，关机再开机时开机计时不清零，记号会一直作数，无人值守的服务器就一直停着。
 */
const FAIL_FAST_HOLD_MS = 30 * 60_000;
export function holdBlocks(hold, revivedBy, bootAtMs = 0, nowMs = Date.now()) {
  if (!['task', 'nanny'].includes(String(revivedBy || ''))) return false;
  const at = Number(hold && hold.at);
  if (!Number.isFinite(at) || at <= 0 || at <= bootAtMs) return false;
  // 记号的时刻比现在还晚，说明系统时间往回调过，按年龄算不出来：放行，监督器会按需要重写。
  return hold.kind !== 'fail-fast' || (nowMs >= at && nowMs - at < FAIL_FAST_HOLD_MS);
}

// 心跳每 10 秒一拍（见下面的 lockTimer）；连丢 12 拍（120 秒）就认定持锁者已经不在服务。
// 阈值取大不取小：宁可晚接管几十秒，也绝不误判成两个监督器同时跑。
const LOCK_STALE_MS = 120_000;

/**
 * 锁还算不算数：**PID 活着不等于持锁者还在**。
 *
 * 真机事故（2026-09-07）：锁里 pid=24416，而那个 PID 此刻已经是**微信**（16:25 才启动）——
 * 原来的监督器早就崩了，操作系统把 PID 回收给了别的进程。旧判据只问「这个 PID 还活着吗」，
 * 于是每次启动都判「锁被活着的监督器占着」→ 交接退出 → **谁也没把后端拉起来**，
 * 产品卡在「正在启动，马上就好…」那一页，而且**自己永远好不了**（每次重试都重演同一遍）。
 * 那次卡了两个多小时，而锁的心跳早已停了 134 分钟——识破它的证据一直就在锁里，只是没人看。
 *
 * 补的是**心跳新鲜度**：连着 12 拍没写 ＝ 要么这个 PID 已经不是当初那个进程（被系统回收了），
 * 要么它自己卡死了——两种情况都该接管，因为它都已经不在服务。
 *
 * 抽成纯函数是为了能离线单测（启动链的改动不许只靠反复真启动去撞）。入参全给进来、不读全局：
 * prev＝锁里的内容，nowMs＝现在，alive＝那个 PID 还在不在，selfPid＝本进程，
 * bootAtMs＝本次开机时刻（0＝不知道）：心跳早于本次开机，那个 PID 就不可能还是当初的监督器——
 * 断电或关机时锁没清掉、两分钟内又开机自启的机器，靠这一条不会对着上次开机的旧锁让位。
 * 返回 { take: 是否接管, why: 人话原因 }。
 */
export function lockVerdict(prev, nowMs, alive, selfPid, bootAtMs = 0) {
  if (!prev || !Number.isInteger(prev.pid)) return { take: true, why: '锁内容读不出 pid' };
  if (prev.pid === selfPid) return { take: true, why: '锁本来就是自己的' };
  if (!alive) return { take: true, why: `pid=${prev.pid} 已经不在` };
  const beat = Number(prev.heartbeatAt) || Number(prev.startedAt) || 0;
  if (!beat) return { take: true, why: `pid=${prev.pid} 活着但锁里没有心跳时刻（老格式）` };
  // 留 5 秒余量：开机时刻由「现在减去开机时长」换算，有误差。
  if (bootAtMs > 0 && beat < bootAtMs - 5_000) return { take: true, why: `锁是上次开机留下的（pid=${prev.pid} 已不是当初的监督器）` };
  const ageMs = nowMs - beat;
  if (ageMs > LOCK_STALE_MS) {
    return {
      take: true,
      why: `pid=${prev.pid} 虽然活着，但锁的心跳已经停了 ${Math.round(ageMs / 1000)} 秒`
        + `（超过 ${Math.round(LOCK_STALE_MS / 1000)} 秒）——多半是这个 pid 被系统回收给了别的进程，`
        + '也可能是它自己卡死了；两种情况它都已经不在服务，接管',
    };
  }
  return { take: false, why: `pid=${prev.pid} 活着且心跳新鲜（${Math.round(ageMs / 1000)} 秒前）` };
}
