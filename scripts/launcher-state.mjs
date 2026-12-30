// Launcher state for every platform. Print only fixed state names and integer PIDs: cmd.exe parses this line.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync, statSync } from 'node:fs';
import { get } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { OWLAGENT_APP_DATA: data, OWLAGENT_PORT, SystemRoot } = process.env;
const port = Number(OWLAGENT_PORT);
// macOS / Linux: the compiled backend holds the single implementation of process and port queries.
const posix = process.platform === 'win32' ? null
  : await import(new URL('../apps/backend/dist/runtime/posix-process.js', import.meta.url).href);
const system = (name, args, encoding = 'utf8') => execFileSync(join(SystemRoot, 'System32', name), args,
  { windowsHide: true, encoding, timeout: 3000, maxBuffer: 8 << 20 });

function liveGuard(file) {
  try {
    const record = JSON.parse(readFileSync(join(data, file), 'utf8'));
    const age = Date.now() - Number(record.heartbeatAt || record.startedAt);
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || !(age >= 0 && age < 90000)) return false;
    process.kill(record.pid, 0);
    const node = posix ? /^node(?:js)?$/.test(basename(posix.posixProcessIdentity(record.pid)?.image || ''))
      : /^"node\.exe",/im.test(system('tasklist.exe', ['/FI', 'PID eq ' + record.pid, '/NH', '/FO', 'CSV']));
    return node && record;
  } catch { return false; }
}

function health(probe) {
  return new Promise(resolve => {
    const request = get({ host: '127.0.0.1', port, path: '/api/health', agent: false }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; if (body.length > 1048576) request.destroy(); });
      response.on('error', () => resolve(null));
      response.on('end', () => {
        try { resolve(response.statusCode === 200 ? JSON.parse(body) : null); }
        catch { resolve(null); }
      });
    });
    if (probe) request.on('socket', socket => socket.once('connect', () => { probe.connected = true; }));
    const timer = setTimeout(() => request.destroy(), 2000);
    request.on('error', () => resolve(null));
    request.on('close', () => { clearTimeout(timer); resolve(null); });
  });
}

const guardPid = () => { try { return JSON.parse(readFileSync(join(data, 'backend-guard.json'), 'utf8')).pid; } catch { return 0; } };

// tasklist answers in the console code page: UTF-8, or GBK on a Chinese system. A name that cannot be read is left out.
function imageName(pid) {
  let raw;
  try { raw = system('tasklist.exe', ['/FI', 'PID eq ' + pid, '/NH', '/FO', 'CSV'], 'buffer'); } catch { return ''; }
  for (const label of ['utf-8', 'gbk']) {
    try { return /^"([^"]+)"/m.exec(new TextDecoder(label, { fatal: true }).decode(raw))?.[1] || ''; } catch { /* try the next one */ }
  }
  return '';
}

if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid OWLAGENT_PORT');
// --explain <pid> <file>: the port is taken, so tell starting.html who holds it. The wording lives in that page.
if (process.argv[2] === '--explain') {
  const pid = Number(process.argv[3]);
  const kind = pid > 0 && pid === guardPid() ? (existsSync(join(data, 'backend.stop')) ? 'stopping' : 'stuck')
    : (await health())?.product === 'OwlAgent' ? 'other' : 'busy';
  const notice = { kind, port, pid: pid > 0 ? pid : 0, name: kind === 'busy' && pid > 0 ? imageName(pid) : '' };
  writeFileSync(process.argv[4], `window.__owlPort=${port};window.__owlNotice=${JSON.stringify(notice)};\n`);
  process.exit(0);
}
const listeners = (posix && posix.posixListeners([port, 38086, 38081])) || new Map();
// On a busy Windows machine both netstat and tasklist can time out while the backend is healthy.
// In that case probe the loopback service directly. A TCP connection alone never means OwlAgent.
let noSnapshot = false;
if (!posix) try {
  for (const line of system('netstat.exe', ['-ano']).split('\n')) {
    const match = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (match) listeners.set(Number(match[1]), Number(match[2]));
  }
} catch { noSnapshot = true; }
// A listener owned by another user has no visible PID (0). It still occupies the port, so report -1.
const owner = listeners.has(port) ? listeners.get(port) || -1 : 0;
// A Windows dry run is a port probe (package verification uses a separate data directory).
// A real double-click must respect the instance recorded in this data directory.
const backendPid = guardPid();
const ours = !posix || owner === backendPid;
const voice = listeners.get(38086) || listeners.get(38081) || 0;
const stopped = existsSync(join(data, 'backend.stop'));
let state = 'COLD';
// Windows can take a full TCP retry interval to reject a connection to a closed port.
const details = !posix && process.env.OWLA_CHECK_START === '1';
const probe = {};
const reply = noSnapshot ? await health(probe) : !stopped && owner && ours ? await health() : null;
const healthy = !stopped && reply?.product === 'OwlAgent' && reply.alive === true;
const validPort = value => Number.isInteger(value) && value > 0 && value <= 65535;
function localInstance() {
  if (!details) return liveGuard('supervisor.lock') || liveGuard('backend-guard.json');
  const backend = liveGuard('backend-guard.json');
  // Older backend records omit the port. Use the supervisor's value in that case.
  return validPort(backend?.port) ? backend : liveGuard('supervisor.lock') || backend;
}
let activePort;
if (!stopped) {
  const guard = (!healthy || details) && localInstance();
  const alternate = details && validPort(guard?.port) && guard.port !== port;
  // If the preferred port belongs to another installation, use our live supervisor's port.
  // Never follow a stale port to an unrelated listener, even if it has a healthy API.
  const alternateOwner = alternate ? listeners.get(guard.port) : undefined;
  if (alternate && (alternateOwner === undefined || (backendPid > 0 && alternateOwner === backendPid))) {
    state = 'STARTING';
    activePort = guard.port;
  } else if (healthy && (!details || noSnapshot || owner === backendPid) && !alternate) {
    state = 'HOT';
  } else if (!healthy && guard && !alternate) {
    state = 'STARTING';
    if (validPort(guard.port)) activePort = guard.port;
  }
}
// Only a real Windows cold start needs the build check. Probes, --dry-run and Unix keep the three-field protocol.
const busyPort = details && state === 'COLD' && probe.connected ? -1 : owner;
if (details && state === 'COLD' && !busyPort) {
  const { installLayout, startFileProblem } = await import('./supervisor-policy.mjs');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { packaged } = installLayout({ root, platform: process.platform, stat: statSync, join, dirname, basename });
  const problem = startFileProblem({
    root, env: process.env, packaged, join,
    readText: readFileSync,
    isFile: (file) => { try { const stat = statSync(file); return stat.isFile() && stat.size > 0; } catch { return false; } },
  });
  if (problem) state = packaged ? 'INCOMPLETE' : 'BUILD';
}
console.log(state, busyPort, voice, ...(details && activePort ? [activePort] : []));
