/** 默认只导出运行摘要。显式要求附日志时再读取排障片段，生成的文件始终留在本机。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createAutostart } from './posix-autostart.mjs';

/** 日志可能带任意正文，过滤只能辅助检查，默认报告靠字段白名单避免收录正文。 */
export function redact(text) {
  let inKey = false;
  return String(text ?? '').split(/\r\n?|\n/).map((line) => {
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(line)) inKey = true;
    if (inKey || /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(line)) {
      if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(line)) inKey = false;
      return '***';
    }
    if (line.length > 16384) return '[超长行已省略]';
    return line
      .replace(/(\b(?:proxy-authorization|authorization|set-cookie|cookie)\s*:\s*).*/gi, '$1***')
      .replace(/((?:"|')?(?:[a-z0-9]+[_-]){0,4}(?:token|secret|password|passwd|api[_-]?key|cookie|authorization|signature|username|phone|mobile|email|姓名|电话|密码|邮箱)(?:"|')?\s*[:=：]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, '$1***')
      .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, '$1 ***')
      .replace(/\b(sk|pk|ak)-[A-Za-z0-9_-]{8,}/gi, '$1-***')
      .replace(/\b(?:github_pat_|gh[opsur]_)[\w-]{12,}/g, '***')
      .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[链接]')
      .replace(/(?:[a-z]:[\\/]+(?:users|documents and settings)|[\\/]+(?:users|home))[\\/]+[^"'\r\n<>|]*/gi, '[个人目录]')
      .replace(/[^\s"'<>@,;:]{1,100}@[a-z0-9.-]+\.[a-z]{2,}/gi, '[邮箱]')
      .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[手机号]')
      .replace(/(用户\s+)\S+(?=\s+停止了生成作业)/g, '$1***');
  }).join('\n');
}

const MAX_LOG_BYTES = 4 * 1024 * 1024;

/** 巨型文件只读有界尾部，截断时丢弃第一条不完整的记录。 */
function readBounded(file, bytes, tail) {
  let fd;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || fs.lstatSync(path.dirname(file)).isSymbolicLink()) return '';
    fd = fs.openSync(file, 'r');
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.ino !== info.ino || actual.dev !== info.dev) return '';
    if (!tail && actual.size > bytes) return '';
    const start = Math.max(0, actual.size - bytes);
    const buf = Buffer.alloc(Math.min(actual.size, bytes));
    let read = 0;
    while (read < buf.length) {
      const size = fs.readSync(fd, buf, read, buf.length - read, start + read);
      if (!size) break;
      read += size;
    }
    const view = buf.subarray(0, read);
    if (start && !view.includes(10)) return '';
    return view.toString('utf8', start ? view.indexOf(10) + 1 : 0);
  } catch { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function endLines(text, n) {
  if (!Number.isSafeInteger(n) || n <= 0) return '';
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-n).join('\n');
}

export function tailLines(file, n) {
  return endLines(readBounded(file, MAX_LOG_BYTES, true), n);
}

function readJson(file) {
  try { return JSON.parse(readBounded(file, 128 * 1024, false)); } catch { return null; }
}

function metrics(obj, names) {
  return Object.fromEntries(names.filter((key) => Number.isSafeInteger(obj?.[key])).map((key) => [key, obj[key]]));
}

function healthRow(line) {
  try {
    const sample = JSON.parse(line);
    const row = metrics(sample, ['rssMB', 'heapMB', 'extMB', 'abMB', 'upSec', 'jobs']);
    if (['worker', 'model', 'off'].includes(sample.vec)) row.vec = sample.vec;
    if (typeof sample.at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(sample.at)) row.at = sample.at;
    return Object.keys(row).length ? JSON.stringify(row) : '';
  } catch { return ''; }
}

/** 收集一份盘点文本（纯装配：把传进来的根目录读一遍），返回字符串。 */
export function buildSupportReport(opts) {
  const root = opts.appDataRoot;
  const now = opts.now || new Date();
  const out = [];
  out.push(`# OwlAgent 盘点 · ${now.toISOString()}`);
  const includeLogs = opts.includeLogs === true;
  out.push(includeLogs ? '含日志片段。分享前请检查个人信息、对话和业务资料。' : '运行摘要。已省略个人目录和原始日志。');
  out.push('版本 ' + (/^\d+\.\d+\.\d+(?:[-+][\w.-]{1,48})?$/.test(opts.version ?? '') ? opts.version : '(未知)'));
  out.push(`Node：${process.version} · 平台：${process.platform} ${process.arch}`);
  {
    if (process.platform !== 'win32') {
      // 只看自启文件在不在，不起系统命令：盘点要能在系统半瘫时跑完。
      const { files } = createAutostart({ root: opts.programRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), layout: { bundled: false, installRoot: '' }, node: process.execPath, env: { ...process.env, OWLAGENT_APP_DATA: root } });
      const found = Object.values(files).filter((f) => fs.existsSync(f));
      out.push(found.length ? '开机自启配置已存在' : '没有找到登录项或系统服务');
    }
    const w = process.platform === 'win32' ? watchdogTaskState() : '';
    const txt = w === 'registered' ? '已注册（进程被杀后 5 分钟内自动拉回）' : w === 'missing' ? '未注册（被杀了没人拉；可跑 scripts\\register-autostart.ps1）' : '未知（非 Windows）';
    if (w) out.push(`看护计划任务 OwlAgentWatchdog：${txt}`);
  }
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(root);
      const freeGB = (Number(st.bavail) * Number(st.bsize)) / 1073741824;
      out.push(`数据根所在盘剩余：${freeGB.toFixed(1)} GB`);
    }
  } catch { /* 拿不到就不写这行 */ }
  try {
    const sup = readJson(path.join(root, 'supervisor.lock'));
    const nan = readJson(path.join(root, 'nanny.lock'));
    const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
    out.push(...guardianLines(sup, nan, Date.now(), alive));
  } catch { /* 读不到 locks 不影响盘点 */ }
  const lastExit = readJson(path.join(root, 'diagnostics', 'last-exit.json'));
  if (lastExit) {
    const result = metrics(lastExit, ['code', 'at', 'ranSec']);
    if (typeof lastExit.signal === 'string' && /^SIG[A-Z0-9]{1,10}$/.test(lastExit.signal)) result.signal = lastExit.signal;
    if (Object.keys(result).length) out.push('\n## 上次退出\n' + JSON.stringify(result));
  }
  const health = tailLines(path.join(root, 'diagnostics', 'health-history.ndjson'), 60)
    .split('\n').map(healthRow).filter(Boolean);
  if (health.length) out.push('\n## 健康快照（health-history）\n' + health.join('\n'));
  const excerpt = (source, title, count) => {
    if (!includeLogs || !source) return;
    const text = endLines(redact(source), count);
    if (text) out.push('\n## ' + title + '\n' + text);
  };
  const readLog = (name) => readBounded(path.join(root, 'logs', name), MAX_LOG_BYTES, true);
  const sup = readLog('supervisor.log');
  const exits = [...sup.matchAll(/--- supervisor os-exit code=(-?\d{1,10})\b/g)].slice(-8);
  if (exits.length) out.push('supervisor os-exit 近期退出码 ' + exits.map((m) => m[1]).join('、'));
  excerpt(sup, '监督器日志', 120);
  if (includeLogs) excerpt(readLog('launcher.log'), '启动器日志', 60);
  let appLogs = [];
  try {
    appLogs = fs.readdirSync(path.join(root, 'logs')).filter((f) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort();
  } catch { /* 没有日志目录 */ }
  const latest = appLogs[appLogs.length - 1];
  if (latest) {
    const full = readLog(latest);
    if (full) {
      const m = countContinuationMarks(full);
      out.push('\n## 续跑痕迹（最新应用日志末尾最多 4MiB）\n' +
        '系统自动续跑 ' + m.autoContinue + ' 次 · 通道侧续跑 ' + m.channelContinue +
        ' 次 · 引擎崩后重开 ' + m.crashResumed + ' 次 · 用户主动停止 ' + m.userStopped + ' 次');
      excerpt(full, '应用日志', 200);
    }
  }
  if (includeLogs) excerpt(readLog('backend-boot.out'), '后端启动输出', 80);
  return out.join('\n');
}


/** 从日志文本里数「续跑/停止」的痕迹（2026-10-21）：原始问题就是「任务中途停了」——
 *  到底是系统自己续做了、还是人点了停止，盘点里先给个数，排障不用一行行翻。 */
export function countContinuationMarks(text) {
  const t = String(text || '');
  const count = (re) => (t.match(re) || []).length;
  return {
    autoContinue: count(/系统自动续跑/g),
    channelContinue: count(/通道侧续跑/g),
    userStopped: count(/停止了生成作业/g),
    crashResumed: count(/已自动重开接着做/g),
  };
}

/**
 * 看护计划任务在不在（2026-10-21）：今天本机的监督器无声死过一次，应用就一直躺着——
 *   计划任务本该 5 分钟内把它拉回来。盘点里把这一项写出来：没注册就别指望自愈。
 *   只查不问，绝不顺手注册（改系统状态得由人决定）。
 */
export function watchdogTaskState(runner) {
  if (!runner && process.platform !== 'win32') return 'unknown';
  const run = runner || (() => execFileSync('schtasks', ['/Query', '/TN', 'OwlAgentWatchdog'], { stdio: 'ignore', timeout: 3000 }));
  try { run(); return 'registered'; } catch { return 'missing'; }
}

/**
 * 看护链状态（2026-10-21）：supervisor.lock / nanny.lock 里各记着 pid 与心跳。
 *   盘点里写清「谁活着、心跳多久没跳」，排障时一眼知道是没人看护，还是看护在但后端倒了。
 *   纯函数（pid 存活由调用方判定），便于单测。
 */
export function guardianLines(sup, nanny, now, alive) {
  const out = [];
  const fmt = (label, lock) => {
    if (!lock || !Number.isInteger(lock.pid)) return `${label}：没有锁文件（多半没在跑）`;
    const isAlive = alive(lock.pid);
    const hb = Number(lock.heartbeatAt || lock.at || 0); // nanny 写 at，supervisor 写 heartbeatAt
    const age = hb ? Math.max(0, Math.round((now - hb) / 1000)) : -1;
    return `${label}：pid=${lock.pid} ${isAlive ? '活着' : '已不在'}${age >= 0 ? ` · 心跳 ${age} 秒前` : ' · 无心跳字段'}`;
  };
  out.push(fmt('监督器 supervisor', sup));
  out.push(fmt('看护的看护 nanny', nanny));
  return out;
}
const isMain = (() => {
  try { return !!process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--include-logs')) {
    const help = args.length === 1 && args[0] === '--help';
    const print = help ? console.log : console.error;
    print('用法  node scripts/support-bundle.mjs [--include-logs]');
    print('默认仅写运行摘要。添加 --include-logs 会附上日志片段，可能包含敏感内容，分享前请自行核对。');
    process.exit(help ? 0 : 2);
  }
  const dataRoot = process.env.OWLAGENT_APP_DATA || path.join(os.homedir(), '.owlagent', 'app');
  let version = '';
  try { version = (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version || ''; } catch { /* 无版本号 */ }
  const text = buildSupportReport({ appDataRoot: dataRoot, version, includeLogs: args[0] === '--include-logs' });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('') + '-' +
    [pad(d.getHours()), pad(d.getMinutes()), pad(d.getSeconds())].join('');
  const dir = path.join(dataRoot, 'diagnostics');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('LINK');
    let dest;
    for (let i = 0; i < 1000; i++) {
      const name = 'support-' + stamp + (i ? '-' + i : '') + '.txt';
      try {
        fs.writeFileSync(path.join(dir, name), text + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        dest = path.join(dir, name);
        break;
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    if (!dest) throw new Error('BUSY');
    console.log('盘点已保存在本机 ' + dest);
    console.log('分享前请检查内容，移除不想公开的资料。');
  } catch {
    console.error('无法保存报告，请检查 diagnostics 目录、可用空间和写入权限。');
    process.exitCode = 1;
  }
}
