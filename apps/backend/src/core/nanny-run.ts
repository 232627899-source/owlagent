/**
 * 看护的看护·运行体（2026-10-21）：逻辑只有这一份，入口两个——
 *   · `nanny-main.js`（编译产物，随包发布：打包只拷 scripts 里的两个文件，脚本版到不了用户机器）；
 *   · 开发期可直接 `node apps/backend/dist/core/nanny-main.js`。
 *
 * 盯的是 supervisor.lock 的心跳：超时或 pid 不在 → detached 拉起监督器；见到停止旗标 → 立刻退出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tryInstanceLock } from '../../../../scripts/instance-lock.mjs';

export interface NannyOptions {
  dataRoot?: string;
  supervisor?: string;
  intervalMs?: number;
  staleMs?: number;
  respawnGapMs?: number;
  /** 测试用：替换日志器。 */
  log?: (line: string) => void;
}

export function runNanny(o: NannyOptions = {}): void {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const DATA = o.dataRoot || process.env.OWLAGENT_APP_DATA || path.join(os.homedir(), '.owlagent', 'app');
  const SUP_LOCK = path.join(DATA, 'supervisor.lock');
  const STOP = path.join(DATA, 'backend.stop');
  const NANNY_LOCK = path.join(DATA, 'nanny.lock');
  const LOG = path.join(DATA, 'logs', 'nanny.log');
  const ROOT = path.resolve(HERE, '..', '..', '..', '..'); // <程序根>：dist/core → dist → backend → apps → root
  const SUP = o.supervisor || process.env.OWL_NANNY_SUP || path.join(ROOT, 'scripts', 'supervisor.mjs');
  const INTERVAL = Math.max(200, o.intervalMs ?? Number(process.env.OWL_NANNY_INTERVAL_MS || 20_000));
  const STALE = Math.max(100, o.staleMs ?? Number(process.env.OWL_NANNY_STALE_MS || 90_000));
  const RESPAWN_GAP = Math.max(INTERVAL, o.respawnGapMs ?? Number(process.env.OWL_NANNY_RESPAWN_GAP_MS || 30_000));

  const log = o.log || ((line: string) => {
    try {
      // 日志只创建末级目录。安装或数据根已经移走时，旧看护不能把它重新建回来。
      try { fs.mkdirSync(path.dirname(LOG)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      try { if (fs.statSync(LOG).size > 1_048_576) fs.renameSync(LOG, LOG + '.1'); } catch { /* 还没有日志 */ }
      fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch { /* 日志写不了也继续看护 */ }
  });

  const pidAlive = (pid: unknown): boolean => {
    const p = Number(pid);
    if (!Number.isInteger(p) || p <= 0) return false;
    try { process.kill(p, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  };
  const readJson = (file: string): Record<string, unknown> | null => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { return null; }
  };
  const stopFlagged = (): boolean => { try { return fs.existsSync(STOP); } catch { return false; } };

  if (!fs.existsSync(DATA) || stopFlagged()) return;
  const startedAt = Date.now();
  // 登记、心跳和退出共用一把短锁。旧进程在长暂停后醒来，必须先确认仍拥有记录。
  const update = (action: 'start' | 'beat' | 'exit'): 'ok' | 'busy' | 'retired' => {
    const unlock = tryInstanceLock(NANNY_LOCK);
    if (!unlock) return 'busy';
    try {
      let prev: Record<string, unknown> | null = null;
      try { prev = JSON.parse(fs.readFileSync(NANNY_LOCK, 'utf8')); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      }
      const mine = prev?.pid === process.pid && prev?.startedAt === startedAt;
      if (action === 'exit') {
        if (mine) fs.unlinkSync(NANNY_LOCK);
        return 'ok';
      }
      if (action === 'start') {
        if (prev && pidAlive(prev.pid) && Number(prev.at || 0) > Date.now() - INTERVAL * 6) return 'retired';
      } else if (!mine) return 'retired';
      const temp = NANNY_LOCK + '.' + process.pid + '.' + startedAt + '.tmp';
      const record = { pid: process.pid, startedAt, at: Date.now() };
      try {
        fs.writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, NANNY_LOCK);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          try { fs.unlinkSync(temp); } catch { /* 写入时尚未创建文件 */ }
        }
        throw e;
      }
      return 'ok';
    } finally { unlock(); }
  };
  try {
    if (update('start') !== 'ok') return;
  } catch (e) { log('看护登记失败：' + (e as Error).message); return; }
  process.once('exit', () => { try { update('exit'); } catch { /* 下次启动检查持有者是否还在 */ } });
  log(`nanny 上岗 pid=${process.pid} · 轮询 ${INTERVAL}ms · 心跳阈值 ${STALE}ms`);

  let lastSpawnAt = 0;
  let lastTickAt = Date.now();
  // 本次开机时刻（约数）。监督器判定「重启治不好」时会留 supervisor-hold.json：记号还作数就不拉，
  // 否则告警写着「已停止自动重拉」，几十秒后又被这里拉起来，现场目录越堆越多。用户主动启动时监督器会清掉它。
  // 作不作数只有一处判据：scripts/supervisor-policy.mjs 的 holdBlocks（监督器自己也用它）。还没加载到之前，见到本次开机的记号就先不拉。
  const bootAt = Date.now() - os.uptime() * 1000;
  let holdBlocks = (hold: Record<string, unknown>): boolean => Number(hold.at || 0) > bootAt;
  void import(pathToFileURL(path.join(ROOT, 'scripts', 'supervisor-policy.mjs')).href)
    .then((policy: { holdBlocks: (hold: unknown, revivedBy: string, bootAtMs: number) => boolean }) => {
      holdBlocks = (hold) => policy.holdBlocks(hold, 'nanny', bootAt);
    })
    .catch((e: Error) => log(`读不到停拉记号的判据，有记号就不拉起：${e.message}`));
  const onHold = (): boolean => {
    const hold = readJson(path.join(DATA, 'supervisor-hold.json'));
    return !!hold && holdBlocks(hold);
  };
  const health = (now: number): { ok: boolean; why: string } => {
    const lock = readJson(SUP_LOCK);
    if (!lock || !Number.isInteger(lock.pid)) return { ok: false, why: '没有锁' };
    if (!pidAlive(lock.pid)) return { ok: false, why: `pid=${lock.pid} 已不在` };
    const hb = Number(lock.heartbeatAt || 0);
    if (!hb || now - hb > STALE) return { ok: false, why: `心跳 ${Math.round((now - hb) / 1000)} 秒没更新` };
    return { ok: true, why: '' };
  };
  const stop = (): never => { log('见到停止旗标 → 退出'); process.exit(0); };
  // 切换 HTTP / HTTPS 时新启动器会清除停止标记。不能等 20 秒后才检查，
  // 否则上一个看护可能抢先按旧端口和旧代理配置重启监督器。
  fs.watchFile(STOP, { interval: 200, persistent: false }, (current) => {
    if (current.nlink > 0) stop();
  });
  const tick = (): void => {
    if (stopFlagged()) stop();
    if (!fs.existsSync(DATA)) process.exit(0);
    try {
      const state = update('beat');
      if (state === 'retired') process.exit(0);
      if (state === 'busy') return;
    } catch (e) { log('无法核对看护心跳，稍后再试：' + (e as Error).message); return; }
    if (stopFlagged()) stop();
    const now = Date.now();
    // 两拍之间隔得离谱＝电脑刚睡醒：监督器和这里一样停了一阵，还没来得及写心跳。这一轮先不判，下一拍再看。
    const slept = now - lastTickAt > INTERVAL * 3 + 10_000;
    lastTickAt = now;
    const h = health(now);
    if (!h.ok && !slept && !onHold() && now - lastSpawnAt >= RESPAWN_GAP) {
      // 锁刚写过、持有者也还在＝可能正在换班，等一等。持有者已经不在就没什么好等的，立刻拉回来。
      let freshBoot = false;
      try { freshBoot = pidAlive(readJson(SUP_LOCK)?.pid) && now - fs.statSync(SUP_LOCK).mtimeMs < STALE; } catch { freshBoot = false; }
      if (!freshBoot) {
        try {
          const child = spawn(process.execPath, [SUP, '--launcher', 'nanny'], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env } });
          child.once('error', (e) => log('拉起监督器失败：' + e.message));
          child.unref();
          log(`监督器不在了（${h.why}）→ 已拉起 pid=${child.pid}`);
          lastSpawnAt = now;
        } catch (e) { log(`拉起监督器失败：${(e as Error).message}`); }
      }
    }
  };

  tick();
  setInterval(tick, INTERVAL);
  setInterval(() => { /* 保活：让事件循环别退出 */ }, 1 << 30);
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}