/**
 * 这台机器的稳定标识（2026-12-23 跨平台版）。
 *
 * 用在两处：自动备份认「哪些包是本机打的」、系统代理的还原存档认「是不是在这台机器上记下的」。
 *  · Windows：主机名，与改动前逐字相同——换了算法，现有用户以前的备份包就全成了没人轮转的孤儿；
 *  · macOS：主机名会随所连网络变（路由器下发的名字），改用硬件 UUID；
 *  · Linux：/etc/machine-id（装系统时生成，之后不变）；
 * 读不到时退回主机名。一次运行内只取一次，保证前后一致。
 */
import fs from 'node:fs';
import os from 'node:os';
import { systemRunner, type ToolRunner } from './run-tool.js';

export interface MachineIdDeps {
  platform?: NodeJS.Platform;
  runner?: ToolRunner;
  /** 读文本文件；测试替换用。 */
  readFile?: (file: string) => string;
}

export function readMachineId(deps: MachineIdDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  if (platform === 'darwin') {
    const r = (deps.runner ?? systemRunner).runSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
    const uuid = /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(r.stdout)?.[1];
    if (uuid) return uuid.toLowerCase();
  } else if (platform !== 'win32') {
    const read = deps.readFile ?? ((f: string) => fs.readFileSync(f, 'utf8'));
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const id = read(file).trim();
        if (/^[0-9a-f]{32}$/.test(id)) return id;
      } catch {
        /* 容器和精简系统里可能没有，试下一个 */
      }
    }
  }
  return os.hostname().toLowerCase();
}

let cached: string | undefined;
export function machineId(): string {
  cached ??= readMachineId();
  return cached;
}
