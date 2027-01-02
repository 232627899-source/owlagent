import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';

// Only inhibit automatic idle sleep. Never change the user's power plan or keep the display on.
// Windows execution state belongs to a thread. Keep that thread waiting for EOF on a private
// pipe so even a hard backend exit releases the request, including with a resident engine pool.
const WINDOWS_IDLE_REQUEST = String.raw`
import ctypes, sys
state = ctypes.WinDLL("kernel32").SetThreadExecutionState
state.argtypes = [ctypes.c_uint32]
state.restype = ctypes.c_uint32
if not state(0x80000001):
    sys.exit(1)
try:
    sys.stdout.buffer.write(b"1")
    sys.stdout.buffer.flush()
    sys.stdin.buffer.read(1)
finally:
    state(0x80000000)
`;

export type AwakeState = 'disabled' | 'idle' | 'starting' | 'active' | 'unavailable';
type Launch = () => ChildProcess;

function platformRequest(python: () => string): Launch | undefined {
  if (process.platform === 'win32') {
    return () => spawn(python(), ['-I', '-S', '-c', WINDOWS_IDLE_REQUEST], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
  }
  // cat echoes once after the inhibitor is acquired, and exits when the parent pipe closes.
  const command = process.platform === 'darwin' ? '/usr/bin/caffeinate' : '/usr/bin/systemd-inhibit';
  if (!existsSync(command) || !existsSync('/bin/cat')) return;
  if (process.platform !== 'darwin' && !existsSync('/run/systemd/system')) return;
  const args = process.platform === 'darwin' ? ['-i'] :
    ['--what=idle', '--mode=block', '--who=OwlAgent', '--why=Task in progress'];
  return () => {
    const child = spawn(command, [...args, '/bin/cat'], { stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.write('1');
    return child;
  };
}

/** One short-lived OS request shared by every workspace. Best effort, never a condition for running a job. */
export function createTaskAwakeGuard(
  python: () => string,
  launch = platformRequest(python),
  enabled = process.env.OWLAGENT_KEEP_AWAKE !== '0',
) {
  let state: AwakeState = !enabled ? 'disabled' : launch ? 'idle' : 'unavailable';
  let current: ChildProcess | undefined;
  let since: number | undefined;
  let retryAt = 0;
  let closed = false;
  const release = () => {
    const child = current;
    if (!child) return;
    current = undefined;
    child.stdin?.end();
    const fallback = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, 3000);
    fallback.unref();
    child.once('close', () => clearTimeout(fallback));
  };
  const sample = (busy: boolean, now = performance.now()): void => {
    if (closed || !enabled || !launch) return;
    if (!busy) {
      since = undefined;
      release();
      state = 'idle';
      return;
    }
    since ??= now;
    if (current || now < retryAt || now - since < 6000) return;
    try {
      const child = launch();
      current = child;
      state = 'starting';
      const fail = () => {
        if (current !== child) return;
        state = 'unavailable';
        retryAt = performance.now() + 300_000;
        release();
      };
      const timeout = setTimeout(fail, 10_000);
      timeout.unref();
      child.stdin?.on('error', fail);
      child.stdout?.on('error', fail);
      child.on('error', fail);
      child.once('close', () => {
        clearTimeout(timeout);
        if (current !== child) return;
        current = undefined;
        state = 'unavailable';
        retryAt = performance.now() + 300_000;
      });
      child.stdout?.once('data', (data: Buffer) => {
        clearTimeout(timeout);
        if (current !== child) return;
        if (data.toString() === '1') state = 'active';
        else fail();
      });
    } catch {
      state = 'unavailable';
      retryAt = now + 300_000;
      release();
    }
  };
  return {
    sample,
    state: () => state,
    close: () => { sample(false); closed = true; },
  };
}
