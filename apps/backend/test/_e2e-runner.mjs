import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function e2eCommand(file, selfContained) {
  if (file.endsWith('.test.ts')) {
    return {
      command: process.execPath,
      args: [fileURLToPath(import.meta.resolve('tsx/cli')), '--test', 'test/' + file],
    };
  }
  return {
    command: process.execPath,
    args: selfContained ? ['test/' + file] : ['test/_run-rpa-isolated.mjs', file],
  };
}

export function npmCommand(args) {
  if (process.platform !== 'win32') return { command: 'npm', args };
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean);
  const cli = candidates.find((p) => existsSync(p));
  if (!cli) throw new Error('找不到 npm-cli.js，无法在无 cmd 外壳下执行 npm');
  return { command: process.execPath, args: [cli, ...args] };
}

const WINDOWS_CLEANUP_IMAGES = new Set([
  'node.exe', 'chrome.exe', 'chromium.exe', 'chrome-headless-shell.exe', 'headless_shell.exe', 'msedge.exe', 'firefox.exe', 'python.exe',
  'powershell.exe', 'pwsh.exe', 'cmd.exe', 'wscript.exe', 'cscript.exe', 'conhost.exe',
  'soffice.exe', 'soffice.bin', 'ffmpeg.exe',
]);

export function windowsProcesses() {
  const result = spawnSync('powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ErrorActionPreference = "Stop"; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath,Name | Select-Object ProcessId,ParentProcessId,Name,@{Name="CreationDate";Expression={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}},ExecutablePath | ConvertTo-Json -Compress'], {
    encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  if (result.status !== 0) throw new Error(`读取 Windows 进程快照失败：${result.stderr || result.error || result.status}`);
  if (!result.stdout.trim()) throw new Error('Windows 进程快照为空');
  const parsed = JSON.parse(result.stdout);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (!rows.some((row) => row.ProcessId === process.pid)) throw new Error('Windows 进程快照不完整');
  return rows.map((row) => ({
    pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId), created: String(row.CreationDate || ''),
    image: String(row.ExecutablePath || row.Name || ''),
  }));
}

export function windowsDescendants(rootPid, rows, original = new Map(), reused = new Set()) {
  const byParent = new Map();
  const births = new Map(rows.map((row) => [row.pid, row.created]));
  for (const row of rows) {
    // 超时期间 Windows 可以复用 PID。旧进程的编号一旦另有主人，不能把新进程及其后代归入测试树。
    if (original.has(row.pid) && original.get(row.pid) !== row.created) {
      reused.add(row.pid);
      continue;
    }
    // PPID 可以指向已退出的进程。当前父进程比孩子还晚出生时，这不是本次测试的后代。
    const parentBirth = original.get(row.ppid) ?? births.get(row.ppid);
    if (Number(row.created) < Number(parentBirth)) continue;
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row);
  }
  const found = [];
  // 首次快照之后浏览器还能创建新进程。即使中间的浏览器已退，也要从已核验的父编号继续找。
  const queue = [...new Set([rootPid, ...original.keys()])].filter((pid) => !reused.has(pid));
  const seen = new Set(queue);
  while (queue.length) {
    const parent = queue.shift();
    for (const row of byParent.get(parent) || []) {
      if (seen.has(row.pid) || reused.has(row.pid) || !WINDOWS_CLEANUP_IMAGES.has(path.win32.basename(row.image).toLowerCase())) continue;
      seen.add(row.pid);
      found.push(row);
      queue.push(row.pid);
    }
  }
  return found;
}

// Windows 在释放资源期间仍会把已退出的进程列入 CIM。此时不能对同一个编号继续 taskkill。
function pidExited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function killWindowsPid(pid, tree) {
  return new Promise((resolve) => {
    let killer;
    try {
      killer = spawn('taskkill', [...(tree ? ['/T'] : []), '/F', '/PID', String(pid)], {
        stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, detail: `taskkill 启动失败：${String(error)}` });
      return;
    }
    let output = '';
    let spawnError = null;
    killer.stdout.on('data', (chunk) => { output += chunk; });
    killer.stderr.on('data', (chunk) => { output += chunk; });
    killer.once('error', (error) => { spawnError = error; });
    killer.once('close', (code, signal) => {
      const detail = String(spawnError || output).trim().slice(-300);
      const result = { ok: !spawnError && code === 0, detail: code === 0 && !spawnError ? '' : `taskkill 退出码 ${code}${signal ? ` · 信号 ${signal}` : ''}${detail ? ` · ${detail}` : ''}` };
      resolve(result);
    });
  });
}

async function killWindowsPids(pids, tree) {
  const failures = [];
  for (const pid of pids) {
    if (pidExited(pid)) continue;
    const result = await killWindowsPid(pid, tree);
    if (!result.ok && !pidExited(pid)) failures.push(result.detail);
  }
  return { ok: !failures.length, detail: failures.join(' / ') };
}

async function taskkillTree(pid, controls = {}) {
  const readProcesses = controls.readProcesses || windowsProcesses;
  const killPids = controls.killPids || killWindowsPids;
  const exited = controls.pidExited || (controls.readProcesses ? () => false : pidExited);
  const original = new Map();
  const reused = new Set();
  try {
    const rows = readProcesses();
    const root = rows.find(row => row.pid === pid);
    if (controls.parentPid && (!root || root.ppid !== controls.parentPid ||
      (controls.launchedAt !== undefined && Number(root.created) > controls.launchedAt))) {
      return { ok: false, detail: '测试进程已退出或编号已复用，未终止其他进程' };
    }
    if (root) original.set(pid, root.created);
    for (const row of windowsDescendants(pid, rows)) original.set(row.pid, row.created);
  } catch (error) {
    // 没有拿到父子关系时，不能按裸编号清掉整棵树。
    return { ok: false, detail: String(error) };
  }
  const deadline = Date.now() + (controls.cleanupMs ?? 20_000);
  const killed = await killPids([pid], true);
  // 即使某个进程自行退出导致批量终止报错，也要核验并收完其他已确认的进程。
  const failures = killed.ok ? [] : [killed.detail];
  let retryAt = Date.now() + 500;
  let retries = 0;
  for (;;) {
    let rows;
    try { rows = readProcesses(); } catch (error) {
      return { ok: false, detail: [...failures, String(error)].join(' / ') };
    }
    // 每次查询都保存新发现的中间进程，否则它在两次查询之间退掉时会漏掉渲染进程。
    const late = windowsDescendants(pid, rows, original, reused);
    for (const row of late) original.set(row.pid, row.created);
    const current = rows.filter((row) => original.has(row.pid) && !reused.has(row.pid) &&
      original.get(row.pid) === row.created && !exited(row.pid));
    if (!current.length) {
      if (late.length && Date.now() < deadline) continue;
      return { ok: !failures.length, detail: failures.join(' / ') };
    }
    if (Date.now() >= deadline) {
      failures.push('进程未退出：' + current.map((row) => row.pid).join(', '));
      return { ok: false, detail: failures.join(' / ') };
    }
    if (retries < 2 && (late.length || Date.now() >= retryAt)) {
      const retried = await killPids(current.map((row) => row.pid), false);
      if (!retried.ok) failures.push(retried.detail);
      retries++;
      retryAt = Date.now() + 500;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(150, Math.max(0, (deadline - Date.now()) / 4))));
  }
}

export async function _taskkillTreeForTest(pid, controls) {
  return taskkillTree(pid, controls);
}

async function defaultKillTree(child, launchedAt) {
  if (!child.pid) return { ok: false, detail: '直接子进程没有 pid' };
  if (process.platform === 'win32') {
    const result = await taskkillTree(child.pid, { parentPid: process.pid, launchedAt });
    // 快照不可用时还能靠直接子进程的句柄收尾，但不能报告清理成功。
    if (!result.ok && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* 保留原来的清理错误 */ }
    }
    return result;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
    // 信号发出不等于已经退出，电脑忙时会差一会儿。等整组都没了再返回。
    const gone = () => { try { return !process.kill(-child.pid, 0); } catch (e) { return e.code === 'ESRCH'; } };
    for (const end = Date.now() + 5_000; !gone(); await new Promise((r) => setTimeout(r, 20))) {
      if (Date.now() > end) return { ok: false, detail: `进程组 ${child.pid} 过了 5 秒还没退干净` };
    }
    return { ok: true, detail: '' };
  } catch (error) {
    if (error && error.code === 'ESRCH') return { ok: true, detail: '' };
    return { ok: false, detail: `POSIX 进程组清理失败：${String(error)}` };
  }
}

export async function runE2eProcess({ command, args, cwd, env, timeoutMs, killTree = defaultKillTree }) {
  return await new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({ code: null, signal: null, output: '', timedOut: false, cleanupError: '', error });
      return;
    }

    const launchedAt = Date.now();
    let out = '';
    let code = null;
    let signal = null;
    let spawnError = null;
    let closed = false;
    let timedOut = false;
    let cleanupDone = false;
    let cleanupError = '';
    let settled = false;

    const settle = () => {
      if (settled || !closed || (timedOut && !cleanupDone)) return;
      clearTimeout(killer);
      settled = true;
      resolve({ code, signal, output: out, timedOut, cleanupError, error: spawnError });
    };

    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > 60000) out = out.slice(-60000);
    });
    child.stderr.on('data', (chunk) => {
      out += chunk;
      if (out.length > 60000) out = out.slice(-60000);
    });
    child.once('error', (error) => { spawnError = error; });
    child.once('close', (exitCode, exitSignal) => {
      code = exitCode;
      signal = exitSignal;
      closed = true;
      settle();
    });

    const killer = setTimeout(() => {
      timedOut = true;
      void (async () => {
        const rootAlive = !closed && child.exitCode === null && child.signalCode === null;
        if (rootAlive) {
          try {
            const result = await killTree(child, launchedAt);
            if (!result || result.ok !== true) cleanupError = result && result.detail ? result.detail : '进程树清理失败';
          } catch (error) {
            cleanupError = String(error);
          }
        }
        cleanupDone = true;
        settle();
      })();
    }, timeoutMs);
  });
}
