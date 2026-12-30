import type { ChildProcess } from 'node:child_process';

export interface E2eCommand {
  command: string;
  args: string[];
}
export interface CleanupResult {
  ok: boolean;
  detail: string;
}
export interface E2eProcessResult {
  code: number | null;
  signal: string | null;
  output: string;
  timedOut: boolean;
  cleanupError: string;
  error: Error | null;
}
export function e2eCommand(file: string, selfContained: boolean): E2eCommand;
export function npmCommand(args: string[]): E2eCommand;
export function runE2eProcess(options: E2eCommand & {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  killTree?: (child: ChildProcess) => Promise<CleanupResult>;
}): Promise<E2eProcessResult>;
export function windowsProcesses(): Array<{ pid: number; ppid: number; created: string; image: string }>;
export function windowsDescendants(rootPid: number, rows: ReturnType<typeof windowsProcesses>): ReturnType<typeof windowsProcesses>;
export function _taskkillTreeForTest(pid: number, controls: {
  parentPid?: number;
  launchedAt?: number;
  pidExited?: (pid: number) => boolean;
  readProcesses?: () => Array<{ pid: number; ppid: number; created: string; image: string }>;
  killPids?: (pids: number[], tree: boolean) => Promise<CleanupResult>;
  cleanupMs?: number;
}): Promise<CleanupResult>;
