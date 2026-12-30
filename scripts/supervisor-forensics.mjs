// OwlAgent 监督器崩溃取证层（T11·2026-09-05）
// 与 scripts/supervisor-policy.mjs（严格纯函数、零 IO）分家：这里允许 IO，但 fs / execFile 一律**从参数进**，
// 单测喂桩即可逐条钉死，真机上才拿真家伙。零第三方依赖（监督器随包自带，装机环境只有 node 内置模块）。
//
// 命门（用户「崩了 5 分钟内自愈」这条已落地的能力绝不许被取证拖坏）：
//   本文件所有函数**永不抛**、永不阻塞重启——留证只许「多留一份材料」，绝不许改变重启判据、也绝不许多等一秒。

/** macOS / Linux 上被信号结束时，说清大概是怎么回事（只写能确定的，拿不准就带「可能」）。 */
const SIGNAL_LABEL = {
  SIGKILL: '被系统强制结束（可能是内存不足）',
  SIGSEGV: '原生层崩溃(SIGSEGV)',
  SIGABRT: '内存耗尽或内部断言失败(SIGABRT)',
  SIGBUS: '原生层崩溃(SIGBUS)',
  SIGILL: '原生层崩溃(SIGILL)',
  SIGTRAP: '原生层崩溃(SIGTRAP)',
};

/** 退出码 → 人话档位。目录名、现场.md 首行、last-exit 记录三处共用同一把尺。signal 只在 macOS / Linux 上有值。 */
export function exitLabel(code, signal = null) {
  if (code === null || code === undefined) return SIGNAL_LABEL[signal] || (signal ? `被信号 ${signal} 结束` : '被信号杀掉');
  switch (Number(code)) {
    case 70: return '致命异常';
    case 71: return '一键重启';
    case 78: return '配置错误';
    case 86: return '看门狗停滞';
    case 3221226505: return '快速失败(0xC0000409)';
    case 1073807364: return '被系统关机结束(0x40010004)';
    case 3221225794: return '启动环境不可用(0xC0000142)';
    default: return '异常退出';
  }
}

/**
 * 归档目录名：exit-<码>-<档位>-<ISO 时间戳>。
 * 时间戳里的冒号与点换成横杠（Windows 目录名里 `:` 非法、`.` 结尾会被吞）。
 * code 为 null（被信号杀掉，拿不到码）时写 signal——绝不写成 exit-null 让人看不懂。
 */
export function archiveDirName(code, kind, atMs, signal = null) {
  const stamp = new Date(atMs).toISOString().replace(/[:.]/g, '-');
  const codePart = code === null || code === undefined ? signal || 'signal' : String(code);
  const kindPart = kind ? `-${kind}` : '';
  return `exit-${codePart}${kindPart}-${stamp}`;
}

/** 现场.md 首行标注：一眼看出这次是哪一档退出，不必再去查码表。 */
export function sceneHeadline(code, kind, signal = null) {
  const codePart = code === null || code === undefined ? signal || 'signal' : String(code);
  return `# 后端异常退出取证（exit=${codePart} · ${exitLabel(code, signal)}${kind ? ` · ${kind}` : ''}）`;
}

/** HKCU 级小转储注册表键（只碰当前用户，绝不动机器级设置）。 */
export const LOCAL_DUMPS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\Windows Error Reporting\\LocalDumps\\node.exe';

/**
 * 注册崩溃小转储（Windows 错误报告 LocalDumps）。**永不抛**，失败只返回原因。
 *   · 非 Windows：跳过（别的系统没这套机制）。
 *   · 此项影响同一用户的所有 node.exe。仅明确设置 OWLAGENT_WER_DUMPS=1 才登记，平时既不写入也不清理已有值。
 *   · DumpType=1 是**小转储**（不是全内存），DumpCount=5 自封顶——磁盘不会被转储撑爆。
 * 注册对象是 node.exe（这台机器该用户的所有 node 进程崩溃都会往 dumpDir 丢一份），
 * 故 dumpDir 单独一层 diagnostics/dumps，且 .dmp 已在 core/zip.ts 里排除出任何备份/交接包。
 * @returns {{ ok: boolean, skipped?: boolean, reason?: string }}
 */
export function registerLocalDumps({ dumpDir, platform, env, execFile }) {
  if (platform !== 'win32') return { ok: false, skipped: true, reason: '非 Windows' };
  if (env?.OWLAGENT_WER_DUMPS !== '1') return {
    ok: false, skipped: true,
    reason: env?.OWLAGENT_WER_DUMPS === '0' ? '已按环境变量关闭' : '没有启用 Windows 小转储登记',
  };
  const values = [
    ['DumpFolder', 'REG_EXPAND_SZ', String(dumpDir)],
    ['DumpCount', 'REG_DWORD', '5'],
    ['DumpType', 'REG_DWORD', '1'],
  ];
  try {
    for (const [name, type, data] of values) {
      execFile('reg', ['add', LOCAL_DUMPS_KEY, '/v', name, '/t', type, '/d', data, '/f'], { windowsHide: true, timeout: 10000 });
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || String(e) };
  }
}

/**
 * 找出这一轮跑出来的致命错误报告（node --report-on-fatalerror 写在 logsDir 的 report.*.json）。
 * 只收 mtime ≥ sinceMs 的——上一轮留下的旧报告绝不混进这次现场，免得误导排障。**永不抛**。
 * @returns {string[]} 绝对路径
 */
export function collectFatalReports({ fs, logsDir, sinceMs }) {
  const out = [];
  try {
    for (const name of fs.readdirSync(logsDir)) {
      if (!/^report\..*\.json$/.test(name)) continue;
      const abs = `${logsDir}/${name}`.replace(/\\/g, '/');
      try {
        const st = fs.statSync(abs);
        if (st.mtimeMs >= Number(sinceMs || 0)) out.push(abs);
      } catch { /* 单个文件读不到就跳过，绝不因此丢掉其余报告 */ }
    }
  } catch { /* 目录读不到＝这轮没有报告，照常走 */ }
  return out;
}

/**
 * 把报告搬进归档目录（一次崩溃的所有证据在同一个文件夹里，发技术支持不用东拼西凑）。
 * rename 失败（跨卷/占用）退回 copy+unlink；再失败就只算这一份没搬成，绝不抛、绝不影响归档主流程。
 * @returns {number} 真搬进去的份数
 */
export function moveFatalReports({ fs, path, files, destDir }) {
  let moved = 0;
  for (const src of files || []) {
    const base = String(src).split(/[\\/]/).pop();
    const dst = path.join(destDir, base);
    try {
      fs.renameSync(src, dst);
      moved += 1;
      continue;
    } catch { /* 跨卷或被占用：退回拷贝 */ }
    try {
      fs.copyFileSync(src, dst);
      try { fs.unlinkSync(src); } catch { /* 删不掉原件也算搬成功——证据在新家了 */ }
      moved += 1;
    } catch { /* 这一份搬不动就算了，其余照搬 */ }
  }
  return moved;
}

/**
 * 给 file:// 打开的启动页留的静态记录（starting.html 是双击本地文件打开的，
 * 浏览器对 file:// 的 fetch/XHR 一律拒绝，只有经典 <script src> 读得到）。
 */
export function lastExitJs(rec) {
  return `window.__owlLastExit=${JSON.stringify(rec)};\n`;
}
